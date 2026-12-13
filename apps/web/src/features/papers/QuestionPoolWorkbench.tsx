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
  getFigureKindLabel,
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

type PoolKindFilter = 'all' | PaperQuestion['kind'];
type PoolStatusFilter = 'all' | PoolStatus;

type PoolPhotoItem = {
  id: string;
  file: File;
  previewUrl: string;
  status: 'queued' | 'recognizing' | 'ready' | 'failed' | 'saved';
  result?: RecognizeQuestionResponse;
  error?: string;
};

type PoolPhotoDraft = {
  subject: string;
  kind: PaperQuestion['kind'];
  optionLayout: OptionLayout;
  maxScoreText: string;
  stemLatex: string;
  optionsText: string;
  answerLatex: string;
  analysisLatex: string;
  kpText: string;
  figureCaption: string;
  keepCroppedFigure: boolean;
  alsoAddToPaper: boolean;
  targetPaperId: string;
  paperQuestionNo: string;
  createdInSession: { question: PoolQuestionView; reused: boolean } | null;
};

const POOL_PHOTO_CONCURRENCY = 3;
const POOL_PHOTO_SESSION_LIMIT = 20;

const POOL_PAGE_SIZE = 50;

function PoolPhotoQueue({
  items,
  activeId,
  busy,
  onSelect,
  onRetry,
  onRemove,
}: {
  items: readonly PoolPhotoItem[];
  activeId: string | null;
  busy: boolean;
  onSelect: (item: PoolPhotoItem) => void;
  onRetry: (item: PoolPhotoItem) => void;
  onRemove: (item: PoolPhotoItem) => void;
}) {
  return (
    <ul aria-label="拍照录题队列" className="mt-3 grid gap-1.5 sm:grid-cols-2">
      {items.map((item, index) => (
        <li key={item.id}>
          <div className="flex items-center gap-1">
            <button
              type="button"
              onClick={() => onSelect(item)}
              disabled={!item.result || busy}
              aria-current={item.id === activeId ? 'true' : undefined}
              className={cn(
                'flex min-w-0 flex-1 items-center gap-2 rounded-[4px] border px-2 py-1.5 text-left text-xs transition-colors',
                item.id === activeId
                  ? 'border-[var(--brand-border)] bg-[var(--brand-tint)] text-[var(--brand-ink)]'
                  : 'border-[var(--border-default)] bg-[var(--bg-surface)]',
                !item.result && 'cursor-default opacity-80',
              )}
            >
              {item.previewUrl && (
                <img src={item.previewUrl} alt="" className="h-10 w-10 shrink-0 rounded-[3px] object-cover" />
              )}
              <span className="min-w-0 flex-1 truncate">{index + 1}. {item.file.name}</span>
              <span className="shrink-0">
                {item.status === 'queued' && '排队中'}
                {item.status === 'recognizing' && '识别中'}
                {item.status === 'ready' && '待核对'}
                {item.status === 'saved' && '已保存'}
                {item.status === 'failed' && '识别失败'}
              </span>
            </button>
            <button
              type="button"
              aria-label={`移除第 ${index + 1} 道拍照题`}
              disabled={busy || item.status === 'recognizing'}
              onClick={() => onRemove(item)}
              className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-[4px] text-[var(--ink-muted)] hover:bg-[var(--bg-subtle)] hover:text-[var(--ink-primary)] disabled:opacity-40"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
          {item.status === 'failed' && (
            <div className="flex items-center justify-between gap-2 px-2 pt-1 text-[11px] text-[var(--verdict-wrong)]">
              <span className="truncate">{item.error || '识别失败'}</span>
              <button type="button" className="shrink-0 underline" onClick={() => onRetry(item)}>
                仅重试此题
              </button>
            </div>
          )}
        </li>
      ))}
    </ul>
  );
}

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
  const [photoItems, setPhotoItems] = useState<PoolPhotoItem[]>([]);
  const [activePhotoId, setActivePhotoId] = useState<string | null>(null);
  const [photoDrafts, setPhotoDrafts] = useState<Record<string, PoolPhotoDraft>>({});
  const previewUrlsRef = useRef<string[]>([]);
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

  const activePhoto = photoItems.find((item) => item.id === activePhotoId);
  const pendingPhotoCount = photoItems.filter((item) => item.status === 'queued').length;
  const hasUnfinishedPhotos = photoItems.some((item) => item.status !== 'saved');

  useEffect(() => {
    const urls = previewUrlsRef.current;
    return () => {
      for (const url of urls) URL.revokeObjectURL?.(url);
    };
  }, []);

  useEffect(() => {
    if (!hasUnfinishedPhotos) return;
    const warnBeforeUnload = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = '';
    };
    window.addEventListener('beforeunload', warnBeforeUnload);
    return () => window.removeEventListener('beforeunload', warnBeforeUnload);
  }, [hasUnfinishedPhotos]);

  useEffect(() => {
    if (pendingPhotoCount === 0) return;
    const activeCount = photoItems.filter((item) => item.status === 'recognizing').length;
    const availableSlots = POOL_PHOTO_CONCURRENCY - activeCount;
    if (availableSlots <= 0) return;

    const queued = photoItems.filter((item) => item.status === 'queued').slice(0, availableSlots);
    if (queued.length === 0) return;
    setPhotoItems((current) =>
      current.map((item) =>
        queued.some((next) => next.id === item.id) ? { ...item, status: 'recognizing' } : item,
      ),
    );
    for (const item of queued) {
      void (async () => {
        try {
          const prepared = await prepareSingleQuestionPhoto(item.file);
          const result = await api.recognizeQuestion({ image: prepared, checkDuplicates: true });
          setPhotoItems((current) =>
            current.map((candidate) =>
              candidate.id === item.id
                ? { ...candidate, status: 'ready', result, error: undefined }
                : candidate,
            ),
          );
        } catch (error) {
          setPhotoItems((current) =>
            current.map((candidate) =>
              candidate.id === item.id
                ? { ...candidate, status: 'failed', error: (error as Error).message }
                : candidate,
            ),
          );
        }
      })();
    }
  }, [photoItems, pendingPhotoCount]);

  useEffect(() => {
    if (recognized || !activePhoto?.result) return;
    showPhotoResult(activePhoto);
  }, [activePhoto?.result, recognized]);

  const showPhotoResult = (item: PoolPhotoItem) => {
    if (!item.result) return;
    if (activePhotoId && recognized) {
      setPhotoDrafts((current) => ({
        ...current,
        [activePhotoId]: {
          subject,
          kind,
          optionLayout,
          maxScoreText,
          stemLatex,
          optionsText,
          answerLatex,
          analysisLatex,
          kpText,
          figureCaption,
          keepCroppedFigure,
          alsoAddToPaper,
          targetPaperId,
          paperQuestionNo,
          createdInSession,
        },
      }));
    }
    setActivePhotoId(item.id);
    setSourcePreviewUrl(item.previewUrl);
    setRecognized(item.result);
    const draft = photoDrafts[item.id];
    if (draft) {
      setSubject(draft.subject);
      setKind(draft.kind);
      setOptionLayout(draft.optionLayout);
      setMaxScoreText(draft.maxScoreText);
      setStemLatex(draft.stemLatex);
      setOptionsText(draft.optionsText);
      setAnswerLatex(draft.answerLatex);
      setAnalysisLatex(draft.analysisLatex);
      setKpText(draft.kpText);
      setFigureCaption(draft.figureCaption);
      setKeepCroppedFigure(draft.keepCroppedFigure);
      setAlsoAddToPaper(draft.alsoAddToPaper);
      setTargetPaperId(draft.targetPaperId);
      setPaperQuestionNo(draft.paperQuestionNo);
      setCreatedInSession(draft.createdInSession);
      setFormError(undefined);
      return;
    }
    const res = item.result;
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
  };

  const handleImageFiles = (files: FileList | readonly File[] | undefined) => {
    if (!files?.length) return;
    const accepted: PoolPhotoItem[] = [];
    for (const file of Array.from(files)) {
      const mime = resolveCorrectionImageMime(file);
      if (!mime) {
        setFormError('仅支持 JPEG、PNG 或 WebP 格式图片');
        continue;
      }
      if (file.size === 0 || file.size > SINGLE_QUESTION_PHOTO_RAW_MAX_BYTES) {
        setFormError('单题图片为空或超过 30 MB 上限，请适当裁剪后重试');
        continue;
      }
      if (photoItems.length + accepted.length >= POOL_PHOTO_SESSION_LIMIT) {
        setFormError(`本次拍照录入最多保留 ${POOL_PHOTO_SESSION_LIMIT} 道，请先移除已完成的队列项目`);
        break;
      }
      const previewUrl = typeof URL.createObjectURL === 'function' ? URL.createObjectURL(file) : '';
      if (previewUrl) previewUrlsRef.current.push(previewUrl);
      accepted.push({
        id: crypto.randomUUID(),
        file,
        previewUrl,
        status: 'queued',
      });
    }
    if (!accepted.length) return;
    setFormError(undefined);
    setPhotoItems((current) => [...current, ...accepted]);
    if (!activePhotoId) setActivePhotoId(accepted[0].id);
  };

  const retryPhoto = (item: PoolPhotoItem) => {
    setPhotoItems((current) =>
      current.map((candidate) =>
        candidate.id === item.id ? { ...candidate, status: 'queued', error: undefined } : candidate,
      ),
    );
  };

  const removePhoto = (item: PoolPhotoItem) => {
    if (item.previewUrl) {
      URL.revokeObjectURL?.(item.previewUrl);
      previewUrlsRef.current = previewUrlsRef.current.filter((url) => url !== item.previewUrl);
    }
    setPhotoItems((current) => current.filter((candidate) => candidate.id !== item.id));
    setPhotoDrafts((current) => {
      const next = { ...current };
      delete next[item.id];
      return next;
    });
    if (activePhotoId === item.id) {
      const nextPhoto = photoItems.find((candidate) => candidate.id !== item.id && candidate.result);
      if (nextPhoto) showPhotoResult(nextPhoto);
      else {
        setActivePhotoId(null);
        setRecognized(null);
        setSourcePreviewUrl(null);
        setStemLatex('');
        setFormError(undefined);
      }
    }
  };

  const handleImageFilesRef = useRef(handleImageFiles);
  handleImageFilesRef.current = handleImageFiles;

  useEffect(() => {
    if (!open) return;
    const onPaste = (e: ClipboardEvent) => {
      const imgs = extractClipboardImageFiles(e.clipboardData);
      if (!imgs.length) return;
      e.preventDefault();
      handleImageFilesRef.current(imgs);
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
      if (activePhotoId) {
        setPhotoItems((current) =>
          current.map((item) =>
            item.id === activePhotoId ? { ...item, status: 'saved' } : item,
          ),
        );
      }
      push(
        res.reused
          ? '题池已存在相同题目，已自动复用避免重复录入'
          : alsoAddToPaper && targetPaperId
            ? '已存入独立题池并同步加入所选试卷'
            : '已直接存入独立题池，可随时勾选零拷贝组卷',
        'success',
      );
      setFormError(undefined);
    },
    onError: (err) => setFormError((err as Error).message),
    onSettled: () => saveLock.release(),
  });

  const busy = saveMutation.isPending || saveLock.locked;

  return (
    <ModalDialog
      open={open}
      preventClose={busy}
      onOpenChange={(next) => {
        if (!next && busy) return;
        onOpenChange(next);
      }}
      title="连续拍照录入题库"
      description="识别在后台按题进行，关闭弹窗后本次会话仍保留队列。刷新页面或离开题库会清除未保存图片和编辑稿。"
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
            disabled={!stemLatex.trim() || busy || (activePhoto && activePhoto.status !== 'ready')}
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
            handleImageFiles(e.dataTransfer.files);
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
              <span className="font-medium">可连续选择照片，识别任务按条显示并行进度</span>
            </div>
            <Button
              size="sm"
              variant="secondary"
              disabled={busy || photoItems.length >= POOL_PHOTO_SESSION_LIMIT}
              className="max-sm:min-h-[40px]"
              onClick={() => fileInputRef.current?.click()}
            >
              <Upload className="h-3.5 w-3.5" />
              拍照 / 选图
            </Button>
            <input
              ref={fileInputRef}
              type="file"
              accept="image/*"
              multiple
              aria-label="选择单题图片入池"
              className="hidden"
              onChange={(e) => {
                handleImageFiles(e.target.files ?? undefined);
                e.target.value = '';
              }}
            />
          </div>
          {photoItems.length > 0 && (
            <PoolPhotoQueue
              items={photoItems}
              activeId={activePhotoId}
              busy={busy}
              onSelect={showPhotoResult}
              onRetry={retryPhoto}
              onRemove={removePhoto}
            />
          )}
          {sourcePreviewUrl && !recognized && !activePhoto && (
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
}: {
  papers: readonly Paper[];
  initialQuery?: string;
}) {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const { push } = useToast();

  const [queryInput, setQueryInput] = useState(initialQuery);
  const [appliedQuery, setAppliedQuery] = useState(initialQuery);
  const [kindFilter, setKindFilter] = useState<PoolKindFilter>('all');
  const [statusFilter, setStatusFilter] = useState<PoolStatusFilter>('all');
  const [offset, setOffset] = useState(0);
  const [selectedMap, setSelectedMap] = useState<Map<string, PoolQuestionView>>(() => new Map());
  const [assembleOpen, setAssembleOpen] = useState(false);
  const [photoCaptureOpen, setPhotoCaptureOpen] = useState(false);
  const redrawTrigger = useRef<HTMLButtonElement>(null);
  const poolSearch = useRef<HTMLInputElement>(null);
  const [redrawTarget, setRedrawTarget] = useState<PoolQuestionView | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<PoolQuestionView | null>(null);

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

  const verifyMutation = useMutation({
    mutationFn: (id: string) => api.verifyPoolQuestion(id),
    onSuccess: (updated) => {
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
      void queryClient.invalidateQueries({ queryKey: ['pool-questions'] });
      push('已确认转正入独立题池', 'success');
    },
    onError: (err) => push((err as Error).message, 'error'),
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

  const deleteMutation = useMutation({
    mutationFn: (id: string) => api.deletePoolQuestion(id),
    onSuccess: (_, id) => {
      setDeleteTarget(null);
      setSelectedMap((prev) => {
        if (!prev.has(id)) return prev;
        const next = new Map(prev);
        next.delete(id);
        return next;
      });
      void queryClient.invalidateQueries({ queryKey: ['pool-questions'] });
      push('题目已从独立题池移除', 'info');
    },
    onError: (err) => push((err as Error).message, 'error'),
  });

  const items = poolQuery.data?.items ?? [];
  const total = poolQuery.data?.total ?? 0;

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
      className={cn(
        'mx-auto max-w-5xl space-y-3.5',
        selectedList.length > 0
          ? 'pb-[calc(9.5rem+env(safe-area-inset-bottom))] sm:pb-28'
          : 'pb-8',
      )}
    >
      {/* 筛选与独立入池工具条 */}
      <div className="flex flex-col gap-2 rounded-[6px] border border-[var(--border-default)] bg-[var(--bg-surface)] px-3.5 py-2.5 sm:flex-row sm:flex-wrap sm:items-center sm:justify-between sm:px-4 sm:py-3">
        <div className="flex min-w-0 flex-1 flex-wrap items-center gap-2">
          <form
            onSubmit={(e) => {
              e.preventDefault();
              setOffset(0);
              setAppliedQuery(queryInput);
            }}
            className="flex w-full min-w-[200px] items-center gap-1.5 sm:w-auto sm:flex-1 sm:max-w-xs"
          >
            <div className="relative min-w-0 flex-1">
              <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-[var(--ink-muted)]" />
              <Input
                ref={poolSearch}
                aria-label="筛选独立题池"
                value={queryInput}
                onChange={(e) => setQueryInput(e.target.value)}
                placeholder="搜题池题干、公式或考点…"
                className="h-8 max-sm:min-h-[40px] pl-8 pr-9 sm:text-xs max-sm:text-[16px]"
              />
              {queryInput && (
                <button
                  type="button"
                  aria-label="清空题池筛选词"
                  onClick={() => {
                    setQueryInput('');
                    setAppliedQuery('');
                    setOffset(0);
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
              setOffset(0);
            }}
            className="h-8 w-36 sm:w-28 max-sm:min-h-[38px] sm:text-xs max-sm:text-[16px]"
          >
            <option value="all">全部题型</option>
            <option value="choice">选择题</option>
            <option value="fill">填空题</option>
            <option value="boolean">判断题</option>
            <option value="written">解答题</option>
          </Select>

          <div role="group" aria-label="按入池状态筛选" className="flex flex-wrap items-center gap-1">
            {(
              [
                { value: 'all', label: '全部状态' },
                { value: 'verified', label: '已入池' },
                { value: 'candidate', label: '待确认候选' },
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
                    setOffset(0);
                  }}
                  className={cn(
                    'inline-flex h-8 max-sm:h-auto max-sm:min-h-[38px] max-sm:py-1 items-center whitespace-nowrap rounded-[4px] border px-2.5 text-xs font-medium transition-colors cursor-pointer',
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
        </div>

        <div className="flex shrink-0 items-center justify-between gap-2 sm:justify-end">
          <span className="font-mono-data text-xs text-[var(--ink-muted)]">共 {total} 题</span>
          <Button
            size="sm"
            variant="brand"
            className="h-8 max-sm:min-h-[38px]"
            onClick={() => setPhotoCaptureOpen(true)}
          >
            <Camera className="h-3.5 w-3.5" />
            单题拍照入池
          </Button>
        </div>
      </div>

      {/* 独立题池列表（1px 细线分割，零框套框） */}
      {poolQuery.isLoading ? (
        <div className="space-y-2 rounded-[6px] border border-[var(--border-default)] bg-[var(--bg-surface)] p-5">
          <Skeleton className="h-5 w-44" />
          <Skeleton className="h-16 w-full" />
          <Skeleton className="h-16 w-full" />
        </div>
      ) : poolQuery.isError ? (
        <EmptyState
          icon={<AlertCircle className="h-6 w-6 text-[var(--verdict-wrong)]" />}
          title="加载独立题池失败"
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
          title={appliedQuery || kindFilter !== 'all' || statusFilter !== 'all' ? '没有符合条件的题目' : '独立题池还是空的'}
          description="提取试卷或单题拍照录题后，题目会以独立实体沉淀于此，支持随时勾选任意题目 1 秒零拷贝组卷。"
          action={
            <Button variant="brand" onClick={() => setPhotoCaptureOpen(true)}>
              <Camera className="h-4 w-4" />
              单题拍照入池
            </Button>
          }
        />
      ) : (
        <ul
          aria-label="独立题池列表"
          className="overflow-hidden rounded-[6px] border border-[var(--border-default)] bg-[var(--bg-surface)] divide-y divide-[var(--border-default)]"
        >
          {items.map((q) => {
            const checked = selectedMap.has(q.id);
            const statusMeta = getPoolStatusMeta(q.poolStatus);
            const hasFigure = Boolean(q.figureImageKey || q.figureSvg);
            return (
              <li
                key={q.id}
                data-pool-question-id={q.id}
                className={cn(
                  'px-4 py-4 sm:px-5 transition-colors',
                  checked ? 'bg-[var(--brand-tint)]/45' : 'hover:bg-[var(--bg-subtle)]/50',
                )}
              >
                <div className="flex items-start gap-3">
                  <div className="pt-0.5 max-sm:-m-1.5 max-sm:flex max-sm:min-h-[40px] max-sm:min-w-[40px] max-sm:items-center max-sm:justify-center">
                    <Checkbox
                      checked={checked}
                      aria-label={`勾选题目加入组卷篮 ${q.id}`}
                      onCheckedChange={(v) => toggleSelect(q, Boolean(v))}
                    />
                  </div>

                  <div className="min-w-0 flex-1 space-y-2.5">
                    {/* 元信息行 + 快捷操作 */}
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex flex-wrap items-center gap-1.5 text-xs">
                        <Badge tone="neutral">{getQuestionKindLabel(q.kind)}</Badge>
                        <span className="font-mono-data text-xs font-semibold text-[var(--ink-primary)]">
                          {formatScore(q.defaultMaxScore)} 分
                        </span>
                        {q.parts && q.parts.length > 0 && (
                          <Badge tone="info">{q.parts.length} 小问</Badge>
                        )}
                        {q.optionLayout === 'in_stem_figure' && (
                          <Badge tone="info">图内嵌选项</Badge>
                        )}
                        {q.figureKind && q.figureKind !== 'none' && (
                          <Badge tone="neutral">{getFigureKindLabel(q.figureKind)}</Badge>
                        )}
                        <Badge tone={statusMeta.tone}>{statusMeta.label}</Badge>
                        {q.answerSource === 'ai_generated' && (
                          <Badge tone="review">AI 拟答</Badge>
                        )}
                        {q.subject && <Badge tone="neutral">{q.subject}</Badge>}
                        <span className="font-mono-data text-[11px] text-[var(--ink-muted)]">
                          已被 {q.usageCount} 份试卷引用
                        </span>
                      </div>

                      <div className="flex flex-wrap items-center gap-1.5">
                        {q.poolStatus === 'candidate' && (
                          <Button
                            size="sm"
                            variant="brand"
                            loading={verifyMutation.isPending && verifyMutation.variables === q.id}
                            className="h-7 max-sm:min-h-[40px] px-2.5 text-[11px]"
                            onClick={() => verifyMutation.mutate(q.id)}
                          >
                            <CheckCircle2 className="h-3.5 w-3.5" />
                            确认入池
                          </Button>
                        )}
                        {hasFigure && (
                          <Button
                            size="sm"
                            variant="secondary"
                            className="h-7 max-sm:min-h-[40px] px-2 text-[11px]"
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
                            aria-label={`删除题池题目 ${q.id}`}
                            className="h-7 max-sm:min-h-[40px] max-sm:min-w-[40px] px-1.5 text-[var(--verdict-wrong)]"
                            onClick={() => setDeleteTarget(q)}
                          >
                            <Trash2 className="h-3.5 w-3.5" />
                          </Button>
                        )}
                      </div>
                    </div>

                    {/* 题干 + 矢量/原图 + 智能选项 + 复合小问 */}
                    <CompositeQuestionView
                      stemLatex={q.stemLatex}
                      figureImageUrl={
                        q.figureImageKey ? api.poolQuestionFigureUrl(q.id, q.figureImageKey) : null
                      }
                      figureSvg={q.figureSvg}
                      figureMode={q.figureMode}
                      figureKind={q.figureKind}
                      figureCaption={q.figureCaption}
                      structuredOptions={q.structuredOptions}
                      optionsJson={q.optionsJson}
                      optionLayout={q.optionLayout}
                      parts={q.parts}
                    />

                    {q.knowledgePoints.length > 0 && (
                      <div className="flex flex-wrap gap-1 pt-0.5">
                        {q.knowledgePoints.map((kp) => (
                          <span
                            key={kp}
                            className="rounded-[3px] border border-[var(--border-default)] bg-[var(--bg-subtle)] px-1.5 py-0.5 text-[11px] text-[var(--ink-secondary)]"
                          >
                            #{kp}
                          </span>
                        ))}
                      </div>
                    )}
                  </div>
                </div>
              </li>
            );
          })}
        </ul>
      )}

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
              onClick={() => setOffset((prev) => Math.max(0, prev - POOL_PAGE_SIZE))}
              className="h-8 max-sm:min-h-[40px]"
            >
              <ChevronLeft className="h-3.5 w-3.5" />
              上一页
            </Button>
            <Button
              size="sm"
              variant="secondary"
              disabled={offset + POOL_PAGE_SIZE >= total || poolQuery.isFetching}
              onClick={() => setOffset((prev) => prev + POOL_PAGE_SIZE)}
              className="h-8 max-sm:min-h-[40px]"
            >
              下一页
              <ChevronRight className="h-3.5 w-3.5" />
            </Button>
          </div>
        </div>
      )}

      {/* 底部普鲁士深群青零拷贝组卷栏 */}
      {selectedList.length > 0 && (
        <div
          data-slot="pool-assemble-bar"
          className="fixed inset-x-4 bottom-[max(1rem,env(safe-area-inset-bottom))] z-30 mx-auto flex max-w-3xl flex-wrap items-center justify-between gap-3 rounded-[6px] border border-[var(--brand-hover)] bg-[var(--brand)] px-4 py-3 text-white shadow-lg"
        >
          <div className="flex flex-wrap items-center gap-2.5 text-xs sm:text-sm">
            <span className="font-mono-data font-bold">
              已选 {selectedList.length} 题 · 合计 {formatScore(selectedTotalScore)} 分
            </span>
            <span className="hidden text-xs text-white/75 sm:inline">
              零拷贝引用题池原题，秒级生成标准电子试卷
            </span>
          </div>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => setSelectedMap(new Map())}
              className="inline-flex min-h-[34px] max-sm:min-h-[40px] items-center rounded-[4px] border border-white/25 px-3 text-xs font-medium text-white/90 hover:bg-white/10 cursor-pointer"
            >
              清空
            </button>
            <button
              type="button"
              onClick={() => setAssembleOpen(true)}
              className="inline-flex min-h-[34px] max-sm:min-h-[40px] items-center gap-1.5 rounded-[4px] bg-white px-3.5 text-xs font-semibold text-[var(--brand-ink)] transition-colors hover:bg-[var(--brand-tint)] cursor-pointer"
            >
              <FileCode2 className="h-3.5 w-3.5" />
              一键组卷
            </button>
          </div>
        </div>
      )}

      <AssemblePaperModal
        open={assembleOpen}
        onOpenChange={setAssembleOpen}
        items={assembleCandidates}
        defaultTitle={`题池精选组卷（${selectedList.length} 题）`}
        onAssembled={(res) => {
          setSelectedMap(new Map());
          push(`已零拷贝组卷「${res.paper.title}」（共 ${res.questions.length} 题）`, 'success', {
            action: {
              label: '去阅卷',
              onClick: () => navigate(`/batches?paperId=${res.paper.id}`),
            },
          });
          navigate(`/papers/${res.paper.id}`);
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
        open={Boolean(deleteTarget)}
        onOpenChange={(v) => {
          if (!v && deleteMutation.isPending) return;
          if (!v) setDeleteTarget(null);
        }}
        title="确认从独立题池删除此题？"
        description="仅未被任何试卷引用的题目可永久删除，删除后无法恢复。"
        confirmLabel="确认删除"
        loading={deleteMutation.isPending}
        onConfirm={() => {
          if (deleteTarget) deleteMutation.mutate(deleteTarget.id);
        }}
      />
    </div>
  );
}
