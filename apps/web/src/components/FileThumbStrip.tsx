import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { LayoutGroup, motion, useReducedMotion } from 'framer-motion';
import {
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  FileText,
  RotateCcw,
  ScanLine,
  Scissors,
  Sparkles,
  Undo2,
  X,
} from 'lucide-react';
import { api } from '@/lib/api';
import {
  base64JpegToFile,
  compressImageForSort,
  hasDistinguishableNaturalOrder,
  isScannableRasterImage,
  mergeReorderedItems,
  prepareImageForScan,
  resolveAllowedMime,
  sortFilesNaturally,
} from '@/lib/files';
import { Button } from '@/components/ui/primitives';
import { IconButton } from '@/components/ui/icon-button';
import { EASE_EDITORIAL } from '@/components/ui/motion';
import { ScanDocumentModal } from '@/components/ScanDocumentModal';
import { useToast } from '@/app/providers';

interface PageHint {
  pageLabel: string;
  questionRange: string;
  rotationDeg: number;
  reason: string;
}

interface FileThumbStripProps {
  files: File[];
  /** 扫描和重排共用最新受控列表，避免同一次渲染中整表覆盖。 */
  onUpdateFiles?: (update: (current: File[]) => File[]) => void;
  onSortFailedChange?: (failed: boolean) => void;
  onMove: (index: number, delta: -1 | 1) => void;
  onReorder?: (order: number[]) => void;
  /** 优先使用的稳定引用重排回调：传递排好序的 File 对象列表，异步排序期间追加的新页绝不丢失 */
  onReorderFiles?: (orderedFiles: File[]) => void;
  /** 扫描增强或裁边后替换单张图片 */
  onReplaceFile?: (index: number, nextFile: File) => void;
  /** 一键批量扫描或还原原图时整体替换文件列表 */
  onReplaceFiles?: (nextFiles: File[]) => void;
  onRemove?: (index: number) => void;
  /** 批次上传多页分组时，把单页拆出为独立一份新答卷 */
  onDetachPage?: (index: number) => void;
  enableAiSort?: boolean;
  /** 仅在表单已请求提交时传入。等待最新页序落地后由父级同步上锁。 */
  onSubmitReady?: (files: File[]) => void;
  disabled?: boolean;
}

/**
 * 多页试卷缩略图条：
 * - 按 File 对象引用增量 diff 创建/回收 ObjectURL（纯重排真正 0 闪烁不重新解码，卸载严格配对 revoke，兼容 StrictMode）
 * - 默认自动按自然文件名/页码静默排好序；对无序号图片（2..12 张）后台静默智能排页，支持低调提示与一键撤销
 * - framer-motion layout 平滑重排动画 + 28px 舒适命中区 + Radix Tooltip
 */
export function FileThumbStrip({
  files,
  onUpdateFiles,
  onSortFailedChange,
  onMove,
  onReorder,
  onReorderFiles,
  onReplaceFile,
  onReplaceFiles,
  onRemove,
  onDetachPage,
  enableAiSort = true,
  onSubmitReady,
  disabled = false,
}: FileThumbStripProps) {
  const { push } = useToast();
  const urlCacheRef = useRef<Map<File, string>>(new Map());
  const [urlSnapshot, setUrlSnapshot] = useState<Map<File, string>>(() => new Map());
  const [failedPreviewFiles, setFailedPreviewFiles] = useState<Set<File>>(() => new Set());
  const reducedMotion = useReducedMotion();
  const [sortState, setSortState] = useState<'ready' | 'auto' | 'explicit' | 'failed'>('ready');
  const sortingAi = sortState === 'explicit';
  const silentSorting = sortState === 'auto';
  const [hints, setHints] = useState<Map<File, PageHint>>(() => new Map());
  const [sortNote, setSortNote] = useState<string | null>(null);
  const [previewKey, setPreviewKey] = useState<string | null>(null);
  const [highlightKey, setHighlightKey] = useState<string | null>(null);
  const undoOrderRef = useRef<File[] | null>(null);
  const [canUndo, setCanUndo] = useState(false);
  // 记录已扫描件 -> 原始文件映射，支持一键还原原图与「已扫描」徽标显示
  const [scannedOriginals, setScannedOriginals] = useState<Map<File, File>>(() => new Map());
  const [batchScanning, setBatchScanning] = useState(false);
  const [batchScanProgress, setBatchScanProgress] = useState<{ done: number; total: number } | null>(null);
  const [scanModalTarget, setScanModalTarget] = useState<File | null>(null);

  const keyMapRef = useRef<WeakMap<File, string>>(new WeakMap());
  const keySeqRef = useRef(0);
  const fileKey = (f: File) => {
    let k = keyMapRef.current.get(f);
    if (!k) {
      k = `thumb-${++keySeqRef.current}`;
      keyMapRef.current.set(f, k);
    }
    return k;
  };

  // 增量 diff：仅对新增 File 创建 ObjectURL、仅对被移除 File 撤销 ObjectURL，纯重排零闪烁
  useEffect(() => {
    const canBlob = typeof URL.createObjectURL === 'function';
    const canRevoke = typeof URL.revokeObjectURL === 'function';
    const cache = urlCacheRef.current;
    const active = new Set(files);
    let changed = false;

    for (const [f, url] of cache) {
      if (!active.has(f)) {
        if (canRevoke) URL.revokeObjectURL(url);
        cache.delete(f);
        changed = true;
      }
    }
    if (canBlob) {
      for (const f of files) {
        if (cache.has(f)) continue;
        const mime = resolveAllowedMime(f);
        if (mime && mime !== 'application/pdf' && mime !== 'image/heic') {
          cache.set(f, URL.createObjectURL(f));
          changed = true;
        }
      }
    }
    setFailedPreviewFiles((prev) => {
      if (prev.size === 0) return prev;
      let pruned = false;
      const next = new Set<File>();
      for (const f of prev) {
        if (active.has(f)) next.add(f);
        else pruned = true;
      }
      return pruned ? next : prev;
    });
    setScannedOriginals((prev) => {
      if (prev.size === 0) return prev;
      let pruned = false;
      const next = new Map<File, File>();
      for (const [f, orig] of prev) {
        if (active.has(f)) next.set(f, orig);
        else pruned = true;
      }
      return pruned ? next : prev;
    });
    setHints((prev) => {
      if (prev.size === 0) return prev;
      let pruned = false;
      const next = new Map<File, PageHint>();
      for (const [f, h] of prev) {
        if (active.has(f)) next.set(f, h);
        else pruned = true;
      }
      return pruned ? next : prev;
    });
    setScanModalTarget((prev) => (prev && !active.has(prev) ? null : prev));
    if (changed || urlSnapshot.size !== cache.size) {
      setUrlSnapshot(new Map(cache));
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [files]);

  // 组件卸载（含 StrictMode 双周期）成对回收全部缓存的 ObjectURL
  useEffect(() => {
    return () => {
      const canRevoke = typeof URL.revokeObjectURL === 'function';
      const cache = urlCacheRef.current;
      if (canRevoke) {
        for (const u of cache.values()) URL.revokeObjectURL(u);
      }
      cache.clear();
    };
  }, []);

  const canReorder = Boolean(onUpdateFiles || onReorderFiles || onReorder);
  const retryButton = useRef<HTMLButtonElement>(null);
  const scanRequest = useRef<{ controller: AbortController; targets: File[] } | null>(null);
  useLayoutEffect(() => () => {
    scanRequest.current?.controller.abort();
    scanRequest.current = null;
  }, []);
  const filesRef = useRef(files);
  useLayoutEffect(() => {
    filesRef.current = files;
    const request = scanRequest.current;
    // 全部原页被移除后无需再等待旧扫描；部分增删只替换仍存在的页。
    if (request && !request.targets.some((file) => files.includes(file))) {
      scanRequest.current = null;
      request.controller.abort();
      setBatchScanning(false);
      setBatchScanProgress(null);
    }
  }, [files]);
  const fileSetSig = files.map(fileKey).sort().join('|');
  // 新文件与提交意图同帧抵达时，不让上一组的 ready 状态提前放行。
  const [activeSig, setActiveSig] = useState<string | null>(null);
  const commitOrderedFiles = (ordered: File[], fallbackOrder?: number[]) => {
    if (onUpdateFiles) {
      // 扫描件继承原页 key；若替换先进入 React 队列，仍按新文件而非原图重排。
      onUpdateFiles((current) => mergeReorderedItems(current, ordered, (file) => keyMapRef.current.get(file) ?? file));
    } else if (onReorderFiles) {
      onReorderFiles(ordered);
    } else if (onReorder) {
      if (fallbackOrder) {
        onReorder(fallbackOrder);
      } else {
        const live = filesRef.current;
        const idxByFile = new Map(live.map((f, i) => [f, i]));
        const out = ordered.map((f) => idxByFile.get(f)).filter((i): i is number => i !== undefined);
        const seen = new Set(out);
        for (let i = 0; i < live.length; i++) if (!seen.has(i)) out.push(i);
        onReorder(out);
      }
    }
  };

  // 自动排页、显式重试共用一个代次。文件集合变化、手调和卸载都会废弃旧结果。
  const sortRun = useRef(0);
  const manualOrder = useRef(false);
  const sortableImages = files.filter(isScannableRasterImage);
  const canSortImages = enableAiSort && sortableImages.length >= 2;
  // 显式排序也可能在手调后启动，清理逻辑不可依赖自动排页是否启用。
  useLayoutEffect(() => () => { sortRun.current += 1; }, [fileSetSig, canReorder, enableAiSort]);

  const applyAiSort = async (automatic = false) => {
    const run = ++sortRun.current;
    setSortState(automatic ? 'auto' : 'explicit');
    try {
      const batch: Parameters<typeof api.sortPages>[0] = [];
      const keys: string[] = [];
      for (const file of sortableImages) {
        const compressed = await compressImageForSort(file);
        if (run !== sortRun.current) return;
        if (!compressed) continue;
        keys.push(fileKey(file));
        batch.push({ index: batch.length, name: file.name, ...compressed });
        if (batch.length === 20) break;
      }
      if (batch.length < 2) throw new Error('至少需要 2 张可识别图片');
      if (sortableImages.length > 20) push('单次最多识别前 20 张图片', 'info');
      const res = await api.sortPages(batch);
      if (run !== sortRun.current) return;

      // 扫描替换复用 key，始终提交当前 File，不把原图写回去。
      const live = filesRef.current;
      const byKey = new Map(live.map((f) => [fileKey(f), f]));
      const sorted = res.order.map((i) => byKey.get(keys[i]));
      if (sorted.length !== keys.length || new Set(sorted).size !== keys.length || sorted.includes(undefined)) {
        throw new Error('返回的页序不完整');
      }
      const nextHints = new Map<File, PageHint>();
      for (const page of res.pages) {
        const file = byKey.get(keys[page.index]);
        if (file) nextHints.set(file, page);
      }
      setHints(nextHints);
      const ordered = sorted.filter((file): file is File => !!file);
      const included = new Set(ordered);
      ordered.push(...live.filter((f) => !included.has(f)));
      if (ordered.some((f, i) => f !== live[i])) {
        undoOrderRef.current = live;
        setCanUndo(true);
        commitOrderedFiles(ordered);
      }
      setSortNote('已自动理顺页序');
      setSortState('ready');
      if (!automatic) push(res.note || 'AI 已完成智能排页序', 'success');
    } catch (err) {
      if (run !== sortRun.current) return;
      setSortState('failed');
      if (!automatic) push(`AI 智能排页序失败：${(err as Error).message}`, 'error');
    }
  };

  useLayoutEffect(() => {
    setActiveSig(fileSetSig);
    setSortState('ready');
    setSortNote(null);
    undoOrderRef.current = null;
    setCanUndo(false);
    if (!canReorder || files.length < 2) {
      manualOrder.current = false;
      return;
    }
    if (manualOrder.current) {
      setSortNote('已保留手动页序');
      return;
    }
    if (hasDistinguishableNaturalOrder(sortableImages.length >= 2 ? sortableImages : files)) {
      const { ordered, order, changed } = sortFilesNaturally(files);
      if (changed) {
        undoOrderRef.current = files;
        setCanUndo(true);
        setSortNote('已自动理顺页序');
        commitOrderedFiles(ordered, order);
      }
    } else if (canSortImages && sortableImages.length <= 12) {
      void applyAiSort(true);
    }
    // 只在文件集合变化时重算，不因同一组文件调序而重启。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [fileSetSig, canReorder, enableAiSort]);

  const awaitingSubmit = Boolean(onSubmitReady);
  useLayoutEffect(() => {
    const failed = awaitingSubmit && sortState === 'failed' && activeSig === fileSetSig;
    onSortFailedChange?.(failed);
    if (failed && !batchScanning && !document.activeElement?.closest('[data-thumb-preview]')) {
      retryButton.current?.focus({ preventScroll: true });
      retryButton.current?.closest('[data-slot="thumb-sort-status"]')?.scrollIntoView({ block: 'center' });
    }
  }, [awaitingSubmit, sortState, activeSig, fileSetSig, batchScanning, onSortFailedChange]);

  // 等父级应用重排/扫描后的真实受控列表再放行，不能在异步 finally 读取旧闭包。
  useEffect(() => {
    if (activeSig === fileSetSig && sortState === 'ready' && !batchScanning && !scanModalTarget && files.length) {
      onSubmitReady?.(files);
    }
  }, [onSubmitReady, activeSig, fileSetSig, sortState, batchScanning, scanModalTarget, files]);

  const keepOrder = () => {
    sortRun.current += 1;
    manualOrder.current = true;
    setSortState('ready');
    setSortNote('已保留手动页序');
    undoOrderRef.current = null;
    setCanUndo(false);
  };

  const undoSort = () => {
    if (!canReorder || !undoOrderRef.current) return;
    const prev = undoOrderRef.current;
    keepOrder();
    commitOrderedFiles(prev);
    push('已恢复排序前的页面顺序', 'info');
  };

  const handleMove = (idx: number, delta: -1 | 1) => {
    keepOrder();
    const f = files[idx];
    if (f) {
      const k = fileKey(f);
      setHighlightKey(k);
      setTimeout(() => setHighlightKey((cur) => (cur === k ? null : cur)), 280);
    }
    onMove(idx, delta);
  };

  const canScan = Boolean(onUpdateFiles || onReplaceFiles || onReplaceFile);
  const unscannedRasterFiles = sortableImages.filter((f) => !scannedOriginals.has(f));
  const scannedCount = files.filter((f) => scannedOriginals.has(f)).length;

  const commitFileReplacement = (replacements: Map<File, File>) => {
    if (replacements.size === 0) return;
    // 复用原文件稳定 key，避免扫描替换触发重排动画闪烁或重复触发自动排页
    for (const [oldFile, nextFile] of replacements) {
      const existingKey = keyMapRef.current.get(oldFile);
      if (existingKey) keyMapRef.current.set(nextFile, existingKey);
    }
    // 同步映射撤销排序快照与页序提示，确保「先排页 -> 再扫描 -> 撤销排序」保留已扫描件并恢复原顺序
    if (undoOrderRef.current) {
      undoOrderRef.current = undoOrderRef.current.map((f) => replacements.get(f) ?? f);
    }
    setHints((prev) => {
      if (prev.size === 0) return prev;
      let moved = false;
      const next = new Map(prev);
      for (const [oldFile, nextFile] of replacements) {
        const existing = next.get(oldFile);
        if (existing) {
          next.delete(oldFile);
          next.set(nextFile, existing);
          moved = true;
        }
      }
      return moved ? next : prev;
    });
    const live = filesRef.current;
    if (onUpdateFiles) {
      onUpdateFiles((current) => current.map((file) => replacements.get(file) ?? file));
    } else if (onReplaceFiles) {
      onReplaceFiles(live.map((f) => replacements.get(f) ?? f));
    } else if (onReplaceFile) {
      live.forEach((f, idx) => {
        const nextFile = replacements.get(f);
        if (nextFile) onReplaceFile(idx, nextFile);
      });
    }
  };

  const applySingleScannedFile = (sourceFile: File, scannedFile: File) => {
    const rootOriginal = scannedOriginals.get(sourceFile) ?? sourceFile;
    setScannedOriginals((prev) => {
      const next = new Map(prev);
      next.delete(sourceFile);
      next.set(scannedFile, rootOriginal);
      return next;
    });
    commitFileReplacement(new Map([[sourceFile, scannedFile]]));
    push('已应用扫描白底效果', 'success');
  };

  const handleRestoreSingleOriginal = (scannedFile: File) => {
    const orig = scannedOriginals.get(scannedFile);
    if (!orig) return;
    setScannedOriginals((prev) => {
      const next = new Map(prev);
      next.delete(scannedFile);
      return next;
    });
    commitFileReplacement(new Map([[scannedFile, orig]]));
    push('已还原该页原始照片', 'info');
  };

  const handleBatchShadowClean = async () => {
    if (!canScan || scanRequest.current || unscannedRasterFiles.length === 0) return;
    const targets = unscannedRasterFiles;
    const request = { controller: new AbortController(), targets };
    scanRequest.current = request;
    const current = () => scanRequest.current === request;
    setBatchScanning(true);
    setBatchScanProgress({ done: 0, total: targets.length });
    const replacements = new Map<File, File>();
    let failedCount = 0;

    try {
      for (let i = 0; i < targets.length; i++) {
        const src = targets[i];
        try {
          if (!filesRef.current.includes(src)) continue;
          const b64 = await prepareImageForScan(src);
          if (!current()) return;
          if (!filesRef.current.includes(src)) continue;
          const res = await api.scanImage(
            { data: b64, mode: 'shadow_clean', deskew: true },
            { signal: request.controller.signal },
          );
          if (!current()) return;
          replacements.set(src, base64JpegToFile(res.data, src.name));
        } catch {
          if (!current()) return;
          failedCount += 1;
        }
        setBatchScanProgress({ done: i + 1, total: targets.length });
      }
      if (!current()) return;
      for (const file of replacements.keys()) {
        if (!filesRef.current.includes(file)) replacements.delete(file);
      }
      if (replacements.size > 0) {
        setScannedOriginals((prev) => {
          const next = new Map(prev);
          for (const [origFile, scannedFile] of replacements) {
            next.set(scannedFile, origFile);
          }
          return next;
        });
        commitFileReplacement(replacements);
        push(
          failedCount > 0
            ? `已完成 ${replacements.size} 张照片白底扫描（${failedCount} 张跳过）`
            : `已为 ${replacements.size} 张照片完成一键扫描净底`,
          'success',
        );
      } else if (failedCount) {
        push('扫描净底失败，请检查网络或重试', 'error');
      }
    } finally {
      if (current()) {
        scanRequest.current = null;
        setBatchScanning(false);
        setBatchScanProgress(null);
      }
    }
  };

  const handleRestoreAllOriginals = () => {
    if (!canScan || batchScanning || scannedCount === 0) return;
    const live = filesRef.current;
    const replacements = new Map<File, File>();
    for (const f of live) {
      const orig = scannedOriginals.get(f);
      if (orig) replacements.set(f, orig);
    }
    if (replacements.size === 0) return;
    setScannedOriginals((prev) => {
      const next = new Map(prev);
      for (const scannedFile of replacements.keys()) {
        next.delete(scannedFile);
      }
      return next;
    });
    commitFileReplacement(replacements);
    push(`已还原 ${replacements.size} 张原始照片`, 'info');
  };

  const showScanToolbar = canScan && sortableImages.length > 0;
  const showStatusStrip =
    showScanToolbar ||
    (canReorder &&
      files.length >= 2 &&
      (Boolean(sortNote) || canUndo || sortingAi || silentSorting || canSortImages));

  return (
    <fieldset disabled={disabled} className="min-w-0 space-y-2.5">
      {showStatusStrip && (
        <div
          data-slot="thumb-sort-status"
          className="relative overflow-hidden rounded-[6px] border border-[var(--border-default)] bg-[var(--bg-subtle)]/80 px-3 py-1.5"
        >
          {(sortingAi || silentSorting || batchScanning) && (
            <div className="absolute inset-x-0 top-0 h-0.5 bg-[var(--brand)]/25">
              <div className="hb-indeterminate h-full w-1/3 bg-[var(--brand)]" />
            </div>
          )}
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div aria-live="polite" className="flex min-w-0 flex-wrap items-center gap-2 text-[12px] text-[var(--ink-secondary)]">
              {batchScanning && batchScanProgress ? (
                <span className="inline-flex items-center gap-1.5 text-[var(--brand)]">
                  <ScanLine className="h-3.5 w-3.5 shrink-0" />
                  <span>
                    正在扫描净底（{batchScanProgress.done}/{batchScanProgress.total}）…
                  </span>
                </span>
              ) : sortingAi || silentSorting ? (
                <span className="inline-flex items-center gap-1.5 text-[var(--brand)]">
                  <Sparkles className="h-3.5 w-3.5 shrink-0" />
                  <span>{onSubmitReady ? '排好页序后自动提交' : '正在识别页序，可手动调整'}</span>
                </span>
              ) : sortState === 'failed' ? (
                <span className="text-[var(--verdict-wrong)]">
                  {onSubmitReady ? '排页失败，未提交。重试成功后自动提交' : '排页失败，已保留原顺序'}
                </span>
              ) : sortNote ? (
                <span className="inline-flex min-w-0 items-center gap-1.5 text-[var(--ink-secondary)]" title={sortNote}>
                  <CheckCircle2 className="h-3.5 w-3.5 shrink-0 text-[var(--verdict-correct)]" />
                  <span className="truncate">{sortNote}</span>
                </span>
              ) : scannedCount > 0 ? (
                <span className="inline-flex items-center gap-1.5 text-[var(--brand-ink)]">
                  <CheckCircle2 className="h-3.5 w-3.5 shrink-0 text-[var(--verdict-correct)]" />
                  <span>已扫描净底 {scannedCount} 张照片</span>
                </span>
              ) : (
                <span className="text-[var(--ink-muted)]">
                  {files.length >= 2
                    ? '可左右微调页序或一键扫描白底'
                    : '支持一键去阴影白底或点击缩略图四角裁边拉平'}
                </span>
              )}
              {(sortState === 'failed' || sortingAi || silentSorting) && (
                <Button size="sm" variant="secondary" className="max-sm:min-h-[40px]" onClick={keepOrder} disabled={batchScanning}>
                  {onSubmitReady ? '按当前顺序提交' : '保留当前顺序'}
                </Button>
              )}
              {canUndo && (
                <Button
                  size="sm"
                  variant="ghost"
                  aria-label="撤销排序"
                  onClick={undoSort}
                  disabled={sortingAi || batchScanning}
                  className="h-6 max-sm:min-h-[40px] px-2 text-[12px] text-[var(--brand)] hover:bg-[var(--brand-tint)]"
                >
                  <RotateCcw className="h-3 w-3" />
                  撤销
                </Button>
              )}
            </div>
            <div className="flex flex-wrap items-center gap-1.5">
              {showScanToolbar && scannedCount > 0 && (
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={batchScanning || sortingAi}
                  onClick={handleRestoreAllOriginals}
                  className="h-6 max-sm:min-h-[40px] shrink-0 px-2 text-[12px] text-[var(--ink-secondary)] hover:text-[var(--ink-primary)]"
                >
                  <Undo2 className="h-3.5 w-3.5" />
                  还原原图
                </Button>
              )}
              {showScanToolbar && unscannedRasterFiles.length > 0 && (
                <Button
                  size="sm"
                  variant="secondary"
                  loading={batchScanning}
                  disabled={sortingAi}
                  onClick={() => void handleBatchShadowClean()}
                  className="h-6 max-sm:min-h-[40px] shrink-0 px-2.5 text-[12px] text-[var(--brand)] border-[var(--brand-border)] bg-[var(--brand-tint)]/70 hover:bg-[var(--brand-tint)]"
                >
                  <ScanLine className="h-3.5 w-3.5" />
                  {batchScanning ? '扫描中…' : '一键扫描净底'}
                </Button>
              )}
              {canSortImages && canReorder && (
                <Button
                  size="sm"
                  variant="ghost"
                  ref={retryButton}
                  loading={sortingAi}
                  disabled={silentSorting || batchScanning}
                  onClick={() => void applyAiSort()}
                  className="h-6 max-sm:min-h-[40px] shrink-0 px-2 text-[12px] text-[var(--ink-secondary)] hover:text-[var(--brand)]"
                >
                  <Sparkles className="h-3.5 w-3.5" />
                  {sortingAi ? '正在识别…' : sortState === 'failed' ? '重试排页' : 'AI 智能排页序'}
                </Button>
              )}
            </div>
          </div>
        </div>
      )}

      <div className="grid grid-cols-[repeat(auto-fill,minmax(108px,1fr))] max-sm:grid-cols-2 gap-2.5">
        <LayoutGroup>
          {files.map((file, idx) => {
            const url = failedPreviewFiles.has(file) ? null : (urlSnapshot.get(file) ?? null);
            const mime = resolveAllowedMime(file);
            const hint = hints.get(file);
            const k = fileKey(file);
            const previewing = previewKey === k;
            const highlighted = highlightKey === k || previewing;
            const scannable = canScan && isScannableRasterImage(file);
            const isScanned = scannedOriginals.has(file);
            return (
              <motion.div
                layout={reducedMotion ? false : 'position'}
                key={k}
                initial={reducedMotion ? false : { opacity: 0 }}
                animate={{ opacity: 1 }}
                transition={{ duration: reducedMotion ? 0 : 0.15, ease: EASE_EDITORIAL }}
                className={`group relative flex flex-col overflow-hidden rounded-[6px] border bg-[var(--bg-surface)] shadow-2xs transition-[border-color,box-shadow] duration-150 ${
                  highlighted
                    ? 'border-[var(--brand)] ring-2 ring-[var(--brand)]/20'
                    : 'border-[var(--border-default)] hover:border-[var(--border-strong)]'
                }`}
              >
                <div className="relative flex aspect-[3/4] w-full items-center justify-center overflow-hidden bg-[var(--bg-subtle)]">
                  {url ? (
                    <button
                      type="button"
                      data-thumb-preview
                      aria-pressed={previewing}
                      aria-label={`查看第 ${idx + 1} 页全图`}
                      onClick={() => setPreviewKey(previewing ? null : k)}
                      className="h-full w-full cursor-pointer focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[var(--brand)]"
                    >
                      <img
                        src={url}
                        alt={`第 ${idx + 1} 页`}
                        decoding="async"
                        onError={() =>
                          setFailedPreviewFiles((prev) => {
                            if (prev.has(file)) return prev;
                            const next = new Set(prev);
                            next.add(file);
                            return next;
                          })
                        }
                        className={previewing ? 'h-full w-full object-contain' : 'h-full w-full object-cover'}
                      />
                    </button>
                  ) : (
                    <div className="flex w-full min-w-0 flex-col items-center gap-1 px-2 text-center text-[10px] text-[var(--ink-muted)]">
                      <FileText className="h-6 w-6 text-[var(--brand)]" />
                      <span className="font-medium text-[var(--ink-secondary)]">
                        {mime === 'application/pdf'
                          ? 'PDF 文档'
                          : mime === 'image/heic'
                            ? 'HEIC 照片'
                            : '图片文件'}
                      </span>
                      <span className="w-full truncate px-1" title={file.name}>
                        {file.name}
                      </span>
                    </div>
                  )}
                  <div className="pointer-events-none absolute left-1.5 top-1.5 flex items-center gap-1">
                    <span className="rounded-[3px] bg-black/75 px-1.5 py-0.5 font-mono-data text-[10px] font-medium text-white">
                      P{idx + 1}
                    </span>
                    {isScanned && (
                      <span
                        data-slot="thumb-scanned-badge"
                        className="rounded-[3px] bg-[var(--brand)] px-1.5 py-0.5 text-[9px] font-medium text-white"
                      >
                        已扫描
                      </span>
                    )}
                  </div>
                  <div className="absolute right-1.5 top-1.5 flex items-center gap-1 max-sm:flex-col transition-opacity duration-150 [@media(hover:hover)]:opacity-0 [@media(hover:hover)]:group-hover:opacity-100 group-focus-within:opacity-100">
                    {scannable && (
                      <IconButton
                        aria-label={`扫描裁边第 ${idx + 1} 页`}
                        tooltip="扫描裁边"
                        tone="dark"
                        disabled={batchScanning}
                        onClick={() => setScanModalTarget(file)}
                        className="h-7 w-7 max-sm:min-h-[40px] max-sm:min-w-[40px] rounded-[4px] border border-white/25 bg-black/75 hover:bg-[var(--brand)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-link)] focus-visible:ring-offset-2 focus-visible:ring-offset-white"
                      >
                        <ScanLine className="h-3.5 w-3.5" />
                      </IconButton>
                    )}
                    {onDetachPage && files.length > 1 && (
                      <IconButton
                        aria-label={`将第 ${idx + 1} 页拆出为独立答卷`}
                        tooltip="拆出为单独答卷"
                        tone="dark"
                        disabled={batchScanning}
                        onClick={() => onDetachPage(idx)}
                        className="h-7 w-7 max-sm:min-h-[40px] max-sm:min-w-[40px] rounded-[4px] border border-white/25 bg-black/75 hover:bg-[var(--verdict-info)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-link)] focus-visible:ring-offset-2 focus-visible:ring-offset-white"
                      >
                        <Scissors className="h-3.5 w-3.5" />
                      </IconButton>
                    )}
                    {onRemove && files.length > 1 && (
                      <IconButton
                        aria-label={`移除第 ${idx + 1} 页`}
                        tooltip="移除此页"
                        tone="dark"
                        disabled={batchScanning && !onUpdateFiles}
                        onClick={() => onRemove(idx)}
                        className="h-7 w-7 max-sm:min-h-[40px] max-sm:min-w-[40px] rounded-[4px] border border-white/25 bg-black/75 hover:bg-[var(--verdict-wrong)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-link)] focus-visible:ring-offset-2 focus-visible:ring-offset-white"
                      >
                        <X className="h-3.5 w-3.5" />
                      </IconButton>
                    )}
                  </div>
                  {!previewing && hint && (hint.pageLabel || hint.questionRange) && (
                    <div
                      className="pointer-events-none absolute inset-x-0 bottom-0 bg-gradient-to-t from-black/80 via-black/55 to-transparent px-1.5 pb-1 pt-3 text-[10px] leading-tight text-white"
                      title={hint.reason}
                    >
                      <p className="truncate font-medium">
                        {hint.pageLabel || `第${idx + 1}页`}
                        {hint.questionRange ? ` · ${hint.questionRange}` : ''}
                      </p>
                      {hint.rotationDeg !== 0 && (
                        <p className="text-[9px] text-white/90">疑似偏转 {hint.rotationDeg}°</p>
                      )}
                    </div>
                  )}
                </div>
                <div className="flex items-center justify-between border-t border-[var(--border-default)] px-1 py-0.5">
                  <IconButton
                    aria-label="往前移一页"
                    tooltip="前移一页"
                    disabled={idx === 0 || (batchScanning && !onUpdateFiles)}
                    onClick={() => handleMove(idx, -1)}
                    className="h-7 w-7 max-sm:min-h-[40px] max-sm:min-w-[40px]"
                  >
                    <ChevronLeft className="h-3.5 w-3.5" />
                  </IconButton>
                  <span
                    className="truncate px-0.5 font-mono-data text-[10px] text-[var(--ink-muted)]"
                    title={file.name}
                  >
                    {resolveAllowedMime(file) === 'application/pdf' ? `文件 ${idx + 1} · PDF` : `第${idx + 1}页`}
                  </span>
                  <IconButton
                    aria-label="往后移一页"
                    tooltip="后移一页"
                    disabled={idx === files.length - 1 || (batchScanning && !onUpdateFiles)}
                    onClick={() => handleMove(idx, 1)}
                    className="h-7 w-7 max-sm:min-h-[40px] max-sm:min-w-[40px]"
                  >
                    <ChevronRight className="h-3.5 w-3.5" />
                  </IconButton>
                </div>
              </motion.div>
            );
          })}
        </LayoutGroup>
      </div>

      {canScan && (
        <ScanDocumentModal
          open={Boolean(scanModalTarget)}
          onOpenChange={(nextOpen) => {
            if (!nextOpen) setScanModalTarget(null);
          }}
          file={scanModalTarget ? (scannedOriginals.get(scanModalTarget) ?? scanModalTarget) : null}
          onRestoreOriginal={
            scanModalTarget && scannedOriginals.has(scanModalTarget)
              ? () => {
                  handleRestoreSingleOriginal(scanModalTarget);
                  setScanModalTarget(null);
                }
              : undefined
          }
          onApply={(scannedFile) => {
            if (scanModalTarget) {
              applySingleScannedFile(scanModalTarget, scannedFile);
            }
            setScanModalTarget(null);
          }}
        />
      )}
    </fieldset>
  );
}
