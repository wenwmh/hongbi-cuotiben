import { useEffect, useRef, useState } from 'react';
import { AnimatePresence, motion } from 'framer-motion';
import {
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  FileText,
  RotateCcw,
  Scissors,
  Sparkles,
  X,
} from 'lucide-react';
import { api } from '@/lib/api';
import {
  compressImageForSort,
  hasDistinguishableNaturalOrder,
  resolveAllowedMime,
  sortFilesNaturally,
} from '@/lib/files';
import { Button } from '@/components/ui/primitives';
import { IconButton } from '@/components/ui/icon-button';
import { EASE_EDITORIAL } from '@/components/ui/motion';
import { useToast } from '@/app/providers';

interface PageHint {
  pageLabel: string;
  questionRange: string;
  rotationDeg: number;
  reason: string;
}

interface FileThumbStripProps {
  files: File[];
  onMove: (index: number, delta: -1 | 1) => void;
  onReorder?: (order: number[]) => void;
  /** 优先使用的稳定引用重排回调：传递排好序的 File 对象列表，异步排序期间追加的新页绝不丢失 */
  onReorderFiles?: (orderedFiles: File[]) => void;
  onRemove?: (index: number) => void;
  /** 批次上传多页分组时，把单页拆出为独立一份新答卷 */
  onDetachPage?: (index: number) => void;
  enableAiSort?: boolean;
}

/**
 * 多页试卷缩略图条：
 * - 按 File 对象引用增量 diff 创建/回收 ObjectURL（纯重排真正 0 闪烁不重新解码，卸载严格配对 revoke，兼容 StrictMode）
 * - 默认自动按自然文件名/页码静默排好序；对无序号图片（2..12 张）后台静默智能排页，支持低调提示与一键撤销
 * - framer-motion layout 平滑重排动画 + 28px 舒适命中区 + Radix Tooltip
 */
export function FileThumbStrip({
  files,
  onMove,
  onReorder,
  onReorderFiles,
  onRemove,
  onDetachPage,
  enableAiSort = true,
}: FileThumbStripProps) {
  const { push } = useToast();
  const urlCacheRef = useRef<Map<File, string>>(new Map());
  const [urlSnapshot, setUrlSnapshot] = useState<Map<File, string>>(() => new Map());
  const [failedPreviewFiles, setFailedPreviewFiles] = useState<Set<File>>(() => new Set());
  const [sortingAi, setSortingAi] = useState(false);
  const [silentSorting, setSilentSorting] = useState(false);
  const [hints, setHints] = useState<Map<File, PageHint>>(() => new Map());
  const [sortNote, setSortNote] = useState<string | null>(null);
  const [highlightKey, setHighlightKey] = useState<string | null>(null);
  const undoOrderRef = useRef<File[] | null>(null);
  const [canUndo, setCanUndo] = useState(false);
  const lastAutoNaturalSigRef = useRef<string | null>(null);
  const completedAutoAiSigRef = useRef<string | null>(null);
  const silentRunIdRef = useRef(0);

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

  const canReorder = Boolean(onReorderFiles || onReorder);
  const filesRef = useRef(files);
  filesRef.current = files;
  const fileSetSig = files.map(fileKey).sort().join('|');
  const fileSetSigRef = useRef(fileSetSig);
  fileSetSigRef.current = fileSetSig;

  const commitOrderedFiles = (ordered: File[], fallbackOrder?: number[]) => {
    if (onReorderFiles) {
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

  // 默认静默自动排页：仅当可区分自然页序号时立即按文件名排序；无序号图片（2..12 张）跳过假排直接后台静默智能排页
  useEffect(() => {
    if (!canReorder || files.length < 2) {
      silentRunIdRef.current += 1;
      setSilentSorting(false);
      return;
    }
    const capturedSig = fileSetSig;

    const sortableImages = files.filter((f) => {
      const m = resolveAllowedMime(f);
      return m && m !== 'application/pdf' && m !== 'image/heic';
    });
    const naturalCheckTarget = sortableImages.length >= 2 ? sortableImages : files;
    const hasDistinguishableOrder = hasDistinguishableNaturalOrder(naturalCheckTarget);

    if (hasDistinguishableOrder && lastAutoNaturalSigRef.current !== capturedSig) {
      lastAutoNaturalSigRef.current = capturedSig;
      const { ordered, order, changed } = sortFilesNaturally(files);
      if (changed) {
        undoOrderRef.current = [...files];
        setCanUndo(true);
        setSortNote('已自动理顺页序');
        commitOrderedFiles(ordered, order);
      }
    }

    const shouldSilentAiSort =
      enableAiSort &&
      sortableImages.length >= 2 &&
      sortableImages.length <= 12 &&
      !hasDistinguishableOrder &&
      completedAutoAiSigRef.current !== capturedSig;

    if (!shouldSilentAiSort) {
      return;
    }

    const runId = ++silentRunIdRef.current;
    const snapshotFiles = [...files];
    setSilentSorting(true);

    void (async () => {
      try {
        const sortable: Array<{
          file: File;
          payload: { mime: 'image/jpeg' | 'image/png' | 'image/webp'; data: string };
        }> = [];
        for (const f of snapshotFiles) {
          const compressed = await compressImageForSort(f);
          if (silentRunIdRef.current !== runId || fileSetSigRef.current !== capturedSig) return;
          if (compressed) sortable.push({ file: f, payload: compressed });
        }
        if (sortable.length < 2 || sortable.length > 12) {
          if (silentRunIdRef.current === runId && fileSetSigRef.current === capturedSig) {
            completedAutoAiSigRef.current = capturedSig;
          }
          return;
        }
        const res = await api.sortPages(
          sortable.map((item, idx) => ({
            index: idx,
            name: item.file.name,
            mime: item.payload.mime,
            data: item.payload.data,
          })),
        );
        if (silentRunIdRef.current !== runId || fileSetSigRef.current !== capturedSig) return;
        completedAutoAiSigRef.current = capturedSig;

        const nextHints = new Map<File, PageHint>();
        for (const p of res.pages) {
          const entry = sortable[p.index];
          if (entry) {
            nextHints.set(entry.file, {
              pageLabel: p.pageLabel,
              questionRange: p.questionRange,
              rotationDeg: p.rotationDeg,
              reason: p.reason,
            });
          }
        }
        if (nextHints.size > 0) setHints(nextHints);

        const sortedFiles = res.order
          .map((localIdx) => sortable[localIdx]?.file)
          .filter((f): f is File => Boolean(f));
        const sortedSet = new Set(sortedFiles);
        const live = filesRef.current;
        const nextOrdered = [...sortedFiles, ...live.filter((f) => !sortedSet.has(f))];
        const changedByAi =
          nextOrdered.length === live.length && nextOrdered.some((f, i) => f !== live[i]);
        if (changedByAi) {
          undoOrderRef.current = [...live];
          setCanUndo(true);
          setSortNote('已自动理顺页序');
          commitOrderedFiles(nextOrdered);
        }
      } catch {
        // 后台静默排页失败时保持用户现有顺序，不弹出干扰性报错
        if (silentRunIdRef.current === runId && fileSetSigRef.current === capturedSig) {
          completedAutoAiSigRef.current = capturedSig;
        }
      } finally {
        if (silentRunIdRef.current === runId) {
          setSilentSorting(false);
        }
      }
    })();

    return () => {
      if (silentRunIdRef.current === runId) {
        silentRunIdRef.current += 1;
        setSilentSorting(false);
      }
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [fileSetSig, canReorder, enableAiSort]);

  const applyAiSort = async () => {
    if (!canReorder || files.length < 2 || sortingAi) return;
    silentRunIdRef.current += 1;
    setSilentSorting(false);
    const snapshotFiles = [...files];
    setSortingAi(true);
    try {
      const sortable: Array<{
        origIndex: number;
        file: File;
        payload: { mime: 'image/jpeg' | 'image/png' | 'image/webp'; data: string };
      }> = [];
      for (let i = 0; i < snapshotFiles.length; i++) {
        const compressed = await compressImageForSort(snapshotFiles[i]);
        if (compressed) sortable.push({ origIndex: i, file: snapshotFiles[i], payload: compressed });
      }
      if (sortable.length < 2) {
        push('AI 智能排页序需要至少 2 张图片', 'info');
        return;
      }
      if (sortable.length > 20) {
        push('AI 智能排页序单次最多识别 20 张图片，将按前 20 张识别排序', 'info');
      }
      const batch = sortable.slice(0, 20);
      const res = await api.sortPages(
        batch.map((item, idx) => ({
          index: idx,
          name: item.file.name,
          mime: item.payload.mime,
          data: item.payload.data,
        })),
      );
      const nextHints = new Map<File, PageHint>();
      for (const p of res.pages) {
        const entry = batch[p.index];
        if (entry) {
          nextHints.set(entry.file, {
            pageLabel: p.pageLabel,
            questionRange: p.questionRange,
            rotationDeg: p.rotationDeg,
            reason: p.reason,
          });
        }
      }
      setHints(nextHints);
      const sortedFiles = res.order
        .map((localIdx) => batch[localIdx]?.file)
        .filter((f): f is File => Boolean(f));
      const sortedSet = new Set(sortedFiles);
      const snapshotOrdered = [...sortedFiles, ...snapshotFiles.filter((f) => !sortedSet.has(f))];
      undoOrderRef.current = [...filesRef.current];
      setCanUndo(true);
      setSortNote(res.note ? `已自动理顺页序 · ${res.note}` : '已自动理顺页序');
      commitOrderedFiles(snapshotOrdered);
      push(res.note || 'AI 已完成智能排页序', 'success');
    } catch (err) {
      push(`AI 智能排页序失败：${(err as Error).message}`, 'error');
    } finally {
      setSortingAi(false);
    }
  };

  const undoSort = () => {
    if (!canReorder || !undoOrderRef.current) return;
    const prev = undoOrderRef.current;
    undoOrderRef.current = null;
    setCanUndo(false);
    setSortNote(null);
    commitOrderedFiles(prev);
    push('已恢复排序前的页面顺序', 'info');
  };

  const handleMove = (idx: number, delta: -1 | 1) => {
    silentRunIdRef.current += 1;
    completedAutoAiSigRef.current = fileSetSigRef.current;
    setSilentSorting(false);
    const f = files[idx];
    if (f) {
      const k = fileKey(f);
      setHighlightKey(k);
      setTimeout(() => setHighlightKey((cur) => (cur === k ? null : cur)), 280);
    }
    onMove(idx, delta);
  };

  const hasImageForAi =
    enableAiSort &&
    files.filter((f) => {
      const m = resolveAllowedMime(f);
      return m && m !== 'application/pdf' && m !== 'image/heic';
    }).length >= 2;

  const showStatusStrip =
    canReorder && files.length >= 2 && (Boolean(sortNote) || canUndo || sortingAi || silentSorting || hasImageForAi);

  return (
    <div className="space-y-2.5">
      {showStatusStrip && (
        <div
          data-slot="thumb-sort-status"
          className="relative overflow-hidden rounded-[6px] border border-[var(--border-default)] bg-[var(--bg-subtle)]/80 px-3 py-1.5"
        >
          {(sortingAi || silentSorting) && (
            <div className="absolute inset-x-0 top-0 h-0.5 bg-[var(--brand)]/25">
              <div className="hb-indeterminate h-full w-1/3 bg-[var(--brand)]" />
            </div>
          )}
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex min-w-0 flex-wrap items-center gap-2 text-[12px] text-[var(--ink-secondary)]">
              {sortingAi || silentSorting ? (
                <span className="inline-flex items-center gap-1.5 text-[var(--brand)]">
                  <Sparkles className="h-3.5 w-3.5 shrink-0" />
                  <span>{sortingAi ? '正在识别页码与题号…' : '正在后台静默理顺页序…'}</span>
                </span>
              ) : sortNote ? (
                <span className="inline-flex min-w-0 items-center gap-1.5 text-[var(--ink-secondary)]" title={sortNote}>
                  <CheckCircle2 className="h-3.5 w-3.5 shrink-0 text-[var(--verdict-correct)]" />
                  <span className="truncate">{sortNote}</span>
                </span>
              ) : (
                <span className="text-[var(--ink-muted)]">已默认按自然页序排列，可随时左右微调</span>
              )}
              {canUndo && (
                <Button
                  size="sm"
                  variant="ghost"
                  aria-label="撤销排序"
                  onClick={undoSort}
                  disabled={sortingAi}
                  className="h-6 max-sm:min-h-[40px] px-2 text-[12px] text-[var(--brand)] hover:bg-[var(--brand-tint)]"
                >
                  <RotateCcw className="h-3 w-3" />
                  撤销
                </Button>
              )}
            </div>
            {hasImageForAi && (
              <Button
                size="sm"
                variant="ghost"
                loading={sortingAi}
                disabled={silentSorting}
                onClick={() => void applyAiSort()}
                className="h-6 max-sm:min-h-[40px] shrink-0 px-2 text-[12px] text-[var(--ink-secondary)] hover:text-[var(--brand)]"
              >
                <Sparkles className="h-3.5 w-3.5" />
                {sortingAi ? '正在识别…' : 'AI 智能排页序'}
              </Button>
            )}
          </div>
        </div>
      )}

      <div className="grid grid-cols-[repeat(auto-fill,minmax(98px,1fr))] gap-2.5">
        <AnimatePresence initial={false}>
          {files.map((file, idx) => {
            const url = failedPreviewFiles.has(file) ? null : (urlSnapshot.get(file) ?? null);
            const mime = resolveAllowedMime(file);
            const hint = hints.get(file);
            const k = fileKey(file);
            const highlighted = highlightKey === k;
            return (
              <motion.div
                layout="position"
                key={k}
                initial={{ opacity: 0, scale: 0.97 }}
                animate={{ opacity: 1, scale: 1 }}
                exit={{ opacity: 0, scale: 0.95 }}
                transition={{ duration: 0.2, ease: EASE_EDITORIAL }}
                className={`group relative flex flex-col overflow-hidden rounded-lg border bg-[var(--bg-surface)] shadow-2xs transition-[border-color,box-shadow] duration-150 ${
                  highlighted
                    ? 'border-[var(--brand)] ring-2 ring-[var(--brand)]/20'
                    : 'border-[var(--border-default)] hover:border-[var(--border-strong)]'
                }`}
              >
                <div className="relative flex aspect-[3/4] w-full items-center justify-center overflow-hidden bg-[var(--bg-subtle)]">
                  {url ? (
                    <img
                      src={url}
                      alt={`第 ${idx + 1} 页`}
                      onError={() =>
                        setFailedPreviewFiles((prev) => {
                          if (prev.has(file)) return prev;
                          const next = new Set(prev);
                          next.add(file);
                          return next;
                        })
                      }
                      className="h-full w-full object-cover transition-transform duration-200 group-hover:scale-[1.02]"
                    />
                  ) : (
                    <div className="flex flex-col items-center gap-1 px-2 text-center text-[10px] text-[var(--ink-muted)]">
                      <FileText className="h-6 w-6 text-[var(--brand)]" />
                      <span className="font-medium text-[var(--ink-secondary)]">
                        {mime === 'application/pdf'
                          ? 'PDF 文档'
                          : mime === 'image/heic'
                            ? 'HEIC 照片'
                            : '图片文件'}
                      </span>
                      <span className="line-clamp-2 break-all">{file.name}</span>
                    </div>
                  )}
                  <span className="absolute left-1.5 top-1.5 rounded bg-black/75 px-1.5 py-0.5 font-mono-data text-[10px] font-medium text-white">
                    P{idx + 1}
                  </span>
                  <div className="absolute right-1 top-1 flex items-center gap-1 transition-opacity duration-150 [@media(hover:hover)]:opacity-0 [@media(hover:hover)]:group-hover:opacity-100 group-focus-within:opacity-100">
                    {onDetachPage && files.length > 1 && (
                      <IconButton
                        aria-label={`将第 ${idx + 1} 页拆出为独立答卷`}
                        tooltip="拆出为单独答卷"
                        tone="dark"
                        onClick={() => onDetachPage(idx)}
                        className="h-6 w-6 max-sm:min-h-[40px] max-sm:min-w-[40px] rounded-full bg-black/70 hover:bg-[var(--verdict-info)]"
                      >
                        <Scissors className="h-3 w-3" />
                      </IconButton>
                    )}
                    {onRemove && files.length > 1 && (
                      <IconButton
                        aria-label={`移除第 ${idx + 1} 页`}
                        tooltip="移除此页"
                        tone="dark"
                        onClick={() => onRemove(idx)}
                        className="h-6 w-6 max-sm:min-h-[40px] max-sm:min-w-[40px] rounded-full bg-black/70 hover:bg-[var(--verdict-wrong)]"
                      >
                        <X className="h-3 w-3" />
                      </IconButton>
                    )}
                  </div>
                  {hint && (hint.pageLabel || hint.questionRange) && (
                    <div
                      className="absolute inset-x-0 bottom-0 bg-gradient-to-t from-black/80 via-black/55 to-transparent px-1.5 pb-1 pt-3 text-[10px] leading-tight text-white"
                      title={hint.reason}
                    >
                      <p className="truncate font-medium">
                        {hint.pageLabel || `第${idx + 1}页`}
                        {hint.questionRange ? ` · ${hint.questionRange}` : ''}
                      </p>
                      {hint.rotationDeg !== 0 && (
                        <p className="text-[9px] text-amber-200">疑似偏转 {hint.rotationDeg}°</p>
                      )}
                    </div>
                  )}
                </div>
                <div className="flex items-center justify-between border-t border-[var(--border-default)] px-1 py-0.5">
                  <IconButton
                    aria-label="往前移一页"
                    tooltip="前移一页"
                    disabled={idx === 0 || sortingAi}
                    onClick={() => handleMove(idx, -1)}
                    className="h-6 w-6 max-sm:min-h-[40px] max-sm:min-w-[40px]"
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
                    disabled={idx === files.length - 1 || sortingAi}
                    onClick={() => handleMove(idx, 1)}
                    className="h-6 w-6 max-sm:min-h-[40px] max-sm:min-w-[40px]"
                  >
                    <ChevronRight className="h-3.5 w-3.5" />
                  </IconButton>
                </div>
              </motion.div>
            );
          })}
        </AnimatePresence>
      </div>
    </div>
  );
}
