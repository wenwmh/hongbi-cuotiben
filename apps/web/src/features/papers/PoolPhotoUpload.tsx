import { useEffect, useRef, useState } from 'react';
import { Camera, Upload, X } from 'lucide-react';
import { Button } from '@/components/ui/primitives';
import { cn } from '@/components/ui/utils';
import { extractClipboardImageFiles, SINGLE_QUESTION_PHOTO_RAW_MAX_BYTES } from '@/lib/files';
import { resolveCorrectionImageMime } from '@/lib/mistakesApi';
import { usePoolPhotos, type PoolPhotoItem } from './PoolPhotoSession';

const POOL_PHOTO_SESSION_LIMIT = 20;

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
  const list = useRef<HTMLUListElement>(null);
  useEffect(() => {
    const current = list.current?.querySelector('[aria-current="true"]');
    current?.scrollIntoView?.({ block: 'nearest' });
  }, [activeId]);
  return (
    <ul ref={list} aria-label="拍照录题队列" className={cn('mt-3 grid gap-1.5 overflow-y-auto sm:grid-cols-2', activeId && 'max-h-52')}>
      {items.map((item, index) => (
        <li key={item.id} className="min-w-0">
          <div className="flex items-center gap-1">
            <button
              type="button"
              onClick={() => onSelect(item)}
              disabled={item.status === 'saved' || busy}
              aria-current={item.id === activeId ? 'true' : undefined}
              className={cn(
                'flex min-w-0 flex-1 items-center gap-2 rounded-[4px] border px-2 py-1.5 text-left text-xs transition-colors',
                item.id === activeId
                  ? 'border-[var(--brand-border)] bg-[var(--brand-tint)] text-[var(--brand-ink)]'
                  : 'border-[var(--border-default)] bg-[var(--bg-surface)]',
                item.status === 'saved' && 'cursor-default opacity-80',
              )}
            >
              {item.previewUrl && (
                <img src={item.previewUrl} alt="" className="h-10 w-10 shrink-0 rounded-[3px] object-cover" />
              )}
              <span className="min-w-0 flex-1 truncate">{index + 1}. {item.name}</span>
              <span className="shrink-0">
                {item.status === 'queued' && '排队中'}
                {item.status === 'recognizing' && '识别中'}
                {item.status === 'ready' && (item.pooled ? '已入库，待加卷' : '待核对')}
                {item.status === 'saving' && '保存中'}
                {item.status === 'unknown' && (item.pooled ? '加卷待查' : '入库待查')}
                {item.status === 'stale' && '旧稿只读'}
                {item.status === 'interrupted' && '识别中断'}
                {item.status === 'saved' && '已保存'}
                {item.status === 'failed' && '识别失败'}
              </span>
            </button>
            <button
              type="button"
              aria-label={`移除第 ${index + 1} 道拍照题`}
              disabled={busy}
              onClick={() => onRemove(item)}
              className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-[4px] text-[var(--ink-muted)] hover:bg-[var(--bg-subtle)] hover:text-[var(--ink-primary)] disabled:opacity-40"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
          {(item.status === 'failed' || item.status === 'interrupted') && (
            <div className="flex items-center justify-between gap-2 px-2 pt-1 text-xs text-[var(--verdict-wrong)]">
              <span className="truncate">{item.error || '重新识别可能再次计费'}</span>
              <button type="button" disabled={busy} className="shrink-0 underline" onClick={() => onRetry(item)}>
                仅重试此题
              </button>
            </div>
          )}
        </li>
      ))}
    </ul>
  );
}

export function PoolPhotoUpload({
  open,
  busy,
  lockedRef,
  clearFeedback,
  setFormError,
}: {
  open: boolean;
  busy: boolean;
  lockedRef: React.RefObject<boolean>;
  clearFeedback: () => void;
  setFormError: (message: string) => void;
}) {
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [dragOver, setDragOver] = useState(false);
  const photos = usePoolPhotos();
  const { items: photoItems, active: activePhotoId, storage } = photos;
  const activePhoto = photoItems.find((item) => item.id === activePhotoId);
  const expiry = photos.expires && new Date(photos.expires).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' });

  const handleImageFiles = (files: FileList | readonly File[] | undefined) => {
    if (!files?.length || storage === 'loading' || busy || lockedRef.current) return;
    clearFeedback();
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
      accepted.push({
        id: crypto.randomUUID?.() ?? crypto.getRandomValues(new Uint32Array(4)).join('-'),
        name: file.name,
        file,
        previewUrl,
        status: 'queued',
      });
    }
    if (!accepted.length) return;
    photos.update([...photoItems, ...accepted], activePhotoId ?? accepted[0].id);
    photos.pump();
  };

  const retryPhoto = (item: PoolPhotoItem) => {
    if (photos.find(item.id) !== item || !['failed', 'interrupted'].includes(item.status)) return;
    photos.patch(item.id, { status: 'queued', error: undefined });
    photos.pump();
  };

  const removePhoto = (item: PoolPhotoItem) => {
    if (item.status !== 'saved' && !window.confirm('丢弃这道题的本机草稿和原图？')) return;
    URL.revokeObjectURL?.(item.previewUrl);
    const remaining = photoItems.filter((candidate) => candidate.id !== item.id);
    photos.update(remaining, activePhotoId === item.id ? null : activePhotoId);
    clearFeedback();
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

  return (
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
          <span className="font-medium">每张照片一道题，最多 20 张</span>
        </div>
        <Button
          size="sm"
          variant="secondary"
          disabled={busy || storage === 'loading' || photoItems.length >= POOL_PHOTO_SESSION_LIMIT}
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
          aria-label="选择单题图片入库"
          className="hidden"
          onChange={(e) => {
            handleImageFiles(e.target.files ?? undefined);
            e.target.value = '';
          }}
        />
      </div>
      <p role="status" className={cn('mt-2 text-xs', storage === 'memory' ? 'text-[var(--verdict-wrong)]' : 'text-[var(--ink-muted)]')}>
        {storage === 'loading' && '正在读取本机拍照草稿…'}
        {storage === 'writing' && '正在加密暂存拍照草稿，请稍后再刷新。'}
        {storage === 'memory' && `本机暂存不可用或不完整。当前输入仅在内存中保留${expiry ? `至 ${expiry}` : ''}，刷新或关闭标签页可能丢失。`}
        {storage === 'local' && `拍照草稿仅限此账号在本标签页刷新恢复，${expiry ? `${expiry} 到期` : '最多保留 2 小时'}，退出登录即移除恢复密钥。`}
      </p>
      {Boolean(photos.missing) && (
        <p role="alert" className="mt-2 text-xs text-[var(--verdict-wrong)]">
          本次有 {photos.missing} 道拍照题未能恢复，请先核对题库和目标试卷。
        </p>
      )}
      {photoItems.length > 0 && (
        <PoolPhotoQueue
          items={photoItems}
          activeId={activePhotoId}
          busy={busy}
          onSelect={(item) => {
            photos.update(photoItems, item.id);
            clearFeedback();
          }}
          onRetry={retryPhoto}
          onRemove={removePhoto}
        />
      )}
      {activePhoto?.previewUrl && (
        <img
          src={activePhoto.previewUrl}
          alt="单题预览"
          className="mt-2.5 max-h-40 rounded-[4px] border border-[var(--border-default)] object-contain"
        />
      )}
    </div>
  );
}
