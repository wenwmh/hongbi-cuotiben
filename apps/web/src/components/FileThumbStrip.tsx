import { useEffect, useRef, useState } from 'react';
import { AnimatePresence, motion } from 'framer-motion';
import {
  ArrowDownAZ,
  ChevronLeft,
  ChevronRight,
  FileText,
  RotateCcw,
  Scissors,
  Sparkles,
  X,
} from 'lucide-react';
import { api } from '@/lib/api';
import { compressImageForSort, computeNaturalFileOrder, resolveAllowedMime } from '@/lib/files';
import { Button, Spinner } from '@/components/ui/primitives';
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
 * - StrictMode 安全的配对 ObjectURL 生命周期（按 File 对象引用缓存，重排零闪烁）
 * - 支持自然页序瞬间整理 + AI 视觉智能排页序（卷头/页码/题号识别）+ 一键撤销
 * - framer-motion layout 平滑重排动画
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
  const [urlMap, setUrlMap] = useState<Map<File, string>>(() => new Map());
  const [sortingAi, setSortingAi] = useState(false);
  const [hints, setHints] = useState<Map<File, PageHint>>(() => new Map());
  const [sortNote, setSortNote] = useState<string | null>(null);
  const undoOrderRef = useRef<File[] | null>(null);
  const [canUndo, setCanUndo] = useState(false);

  // 为每份 File 对象分配稳定 React key（用于 layout 动画追踪）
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

  useEffect(() => {
    const canBlob = typeof URL.createObjectURL === 'function';
    const next = new Map<File, string>();
    for (const file of files) {
      const mime = resolveAllowedMime(file);
      if (canBlob && mime && mime !== 'application/pdf') {
        next.set(file, URL.createObjectURL(file));
      }
    }
    setUrlMap(next);
    return () => {
      if (typeof URL.revokeObjectURL !== 'function') return;
      for (const u of next.values()) URL.revokeObjectURL(u);
    };
  }, [files]);

  const canReorder = Boolean(onReorderFiles || onReorder);
  const filesRef = useRef(files);
  filesRef.current = files;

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

  const applyNaturalSort = () => {
    if (!canReorder || files.length < 2) return;
    const order = computeNaturalFileOrder(files);
    const unchanged = order.every((origIdx, pos) => origIdx === pos);
    if (unchanged) {
      push('当前已按文件名页码自然顺序排列', 'info');
      return;
    }
    undoOrderRef.current = [...files];
    setCanUndo(true);
    setSortNote('已按文件名数字/页码自然序整理');
    commitOrderedFiles(
      order.map((idx) => files[idx]).filter(Boolean),
      order,
    );
    push('已按自然页序重排页面', 'success');
  };

  const applyAiSort = async () => {
    if (!canReorder || files.length < 2 || sortingAi) return;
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
        push('AI 智能排页序需要至少 2 张图片（PDF 请先按自然页序整理）', 'info');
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
      // 始终基于稳定 File 对象引用传递排序结果，避免异步等待期间新增页被丢弃
      const sortedFiles = res.order
        .map((localIdx) => batch[localIdx]?.file)
        .filter((f): f is File => Boolean(f));
      const sortedSet = new Set(sortedFiles);
      const snapshotOrdered = [...sortedFiles, ...snapshotFiles.filter((f) => !sortedSet.has(f))];
      undoOrderRef.current = [...filesRef.current];
      setCanUndo(true);
      setSortNote(res.note || 'AI 已按卷头、页码与题号重排页序');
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

  const hasImageForAi =
    enableAiSort &&
    files.filter((f) => {
      const m = resolveAllowedMime(f);
      return m && m !== 'application/pdf' && m !== 'image/heic';
    }).length >= 2;

  return (
    <div className="space-y-2.5">
      {canReorder && files.length >= 2 && (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-[var(--border-default)] bg-[var(--bg-subtle)]/80 px-2.5 py-1.5">
          <div className="flex flex-wrap items-center gap-1.5">
            <Button size="sm" variant="secondary" onClick={applyNaturalSort} disabled={sortingAi}>
              <ArrowDownAZ className="h-3.5 w-3.5" />
              自然页序整理
            </Button>
            {hasImageForAi && (
              <Button size="sm" variant="brand" loading={sortingAi} onClick={() => void applyAiSort()}>
                <Sparkles className="h-3.5 w-3.5" />
                {sortingAi ? 'AI 正在识页排序…' : 'AI 智能排页序'}
              </Button>
            )}
            {canUndo && (
              <Button size="sm" variant="ghost" onClick={undoSort} disabled={sortingAi}>
                <RotateCcw className="h-3.5 w-3.5" />
                撤销排序
              </Button>
            )}
          </div>
          {sortNote && (
            <span className="truncate text-[11px] text-[var(--ink-muted)]" title={sortNote}>
              {sortNote}
            </span>
          )}
        </div>
      )}

      <div className="grid grid-cols-3 gap-2.5 sm:grid-cols-4 md:grid-cols-6">
        <AnimatePresence initial={false}>
          {files.map((file, idx) => {
            const url = urlMap.get(file) ?? null;
            const hint = hints.get(file);
            return (
              <motion.div
                layout="position"
                key={fileKey(file)}
                initial={{ opacity: 0, scale: 0.96 }}
                animate={{ opacity: 1, scale: 1 }}
                exit={{ opacity: 0, scale: 0.94 }}
                transition={{ duration: 0.22, ease: EASE_EDITORIAL }}
                className="group relative flex flex-col overflow-hidden rounded-lg border border-[var(--border-default)] bg-[var(--bg-surface)] shadow-2xs transition-colors hover:border-[var(--border-strong)]"
              >
                <div className="relative flex aspect-[3/4] w-full items-center justify-center overflow-hidden bg-[var(--bg-subtle)]">
                  {url ? (
                    <img
                      src={url}
                      alt={`第 ${idx + 1} 页`}
                      className="h-full w-full object-cover transition-transform duration-200 group-hover:scale-[1.03]"
                    />
                  ) : (
                    <div className="flex flex-col items-center gap-1 px-2 text-center text-[10px] text-[var(--ink-muted)]">
                      <FileText className="h-6 w-6 text-[var(--brand)]" />
                      <span className="line-clamp-2 break-all">{file.name}</span>
                    </div>
                  )}
                  <span className="absolute left-1.5 top-1.5 rounded bg-black/75 px-1.5 py-0.5 font-mono-data text-[10px] font-medium text-white">
                    P{idx + 1}
                  </span>
                  {sortingAi && (
                    <div className="absolute inset-0 flex items-center justify-center bg-black/25 backdrop-blur-[1px]">
                      <Spinner className="h-4 w-4 text-white" />
                    </div>
                  )}
                  <div className="absolute right-1 top-1 flex items-center gap-1">
                    {onDetachPage && files.length > 1 && (
                      <button
                        type="button"
                        title="将此页拆出为单独一份答卷"
                        onClick={() => onDetachPage(idx)}
                        className="flex h-5 w-5 items-center justify-center rounded-full bg-black/65 text-white opacity-80 transition hover:bg-[var(--verdict-info)] hover:opacity-100 cursor-pointer"
                      >
                        <Scissors className="h-3 w-3" />
                      </button>
                    )}
                    {onRemove && files.length > 1 && (
                      <button
                        type="button"
                        title="移除此页"
                        onClick={() => onRemove(idx)}
                        className="flex h-5 w-5 items-center justify-center rounded-full bg-black/65 text-white opacity-80 transition hover:bg-[var(--verdict-wrong)] hover:opacity-100 cursor-pointer"
                      >
                        <X className="h-3 w-3" />
                      </button>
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
                <div className="flex items-center justify-between border-t border-[var(--border-default)] px-1 py-1">
                  <button
                    type="button"
                    disabled={idx === 0 || sortingAi}
                    title="往前移一页"
                    onClick={() => onMove(idx, -1)}
                    className="rounded p-0.5 text-[var(--ink-secondary)] hover:bg-[var(--bg-subtle)] disabled:opacity-30 cursor-pointer"
                  >
                    <ChevronLeft className="h-3.5 w-3.5" />
                  </button>
                  <span
                    className="truncate px-0.5 font-mono-data text-[10px] text-[var(--ink-muted)]"
                    title={file.name}
                  >
                    第{idx + 1}页
                  </span>
                  <button
                    type="button"
                    disabled={idx === files.length - 1 || sortingAi}
                    title="往后移一页"
                    onClick={() => onMove(idx, 1)}
                    className="rounded p-0.5 text-[var(--ink-secondary)] hover:bg-[var(--bg-subtle)] disabled:opacity-30 cursor-pointer"
                  >
                    <ChevronRight className="h-3.5 w-3.5" />
                  </button>
                </div>
              </motion.div>
            );
          })}
        </AnimatePresence>
      </div>
    </div>
  );
}
