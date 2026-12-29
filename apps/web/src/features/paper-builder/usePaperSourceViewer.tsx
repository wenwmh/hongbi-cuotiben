import { useEffect, useState } from 'react';
import { PanelLeft } from 'lucide-react';
import { Button } from '@/components/ui/primitives';
import { cn } from '@/components/ui/utils';
import { SOLID_FOCUS_RING } from './editorFocus';

export function usePaperSourceViewer(paperId: string | undefined, pageCount = 0) {
  const [page, setPage] = useState(1);
  const [showSourceViewer, setShowSourceViewer] = useState(true);
  const [narrowPane, setNarrowPane] = useState<'editor' | 'viewer'>('editor');
  const [availability, setAvailability] = useState<Record<number, boolean>>({});
  const failed = pageCount > 0 && availability[page] === false;
  const checking = pageCount > 0 && availability[page] === undefined && Object.values(availability).includes(false);

  useEffect(() => {
    setPage(1);
    setShowSourceViewer(true);
    setNarrowPane('editor');
    setAvailability({});
  }, [paperId]);

  function onImageAvailability(available: boolean) {
    if (availability[page] === available) return;
    setAvailability((prev) => ({ ...prev, [page]: available }));
    if (!available) {
      // 同页手动展开后保留翻页和重试工具栏，避免反复收起。
      setShowSourceViewer(false);
      setNarrowPane('editor');
    }
  }

  const toggle = (
    <Button
      size="sm"
      variant="ghost"
      onClick={() => setShowSourceViewer((v) => !v)}
      className={cn('hidden lg:inline-flex', SOLID_FOCUS_RING)}
    >
      <PanelLeft className="h-3.5 w-3.5" />
      {showSourceViewer ? '收起原卷' : '展开原卷'}
    </Button>
  );

  const notice = (failed || checking) && (
    <div role="status" className="flex items-center gap-3 border-b bg-[var(--bg-subtle)] px-4 py-2 text-xs">
      {checking ? (
        <span>正在加载原卷第 {page} 页，加载成功后可框选配图。</span>
      ) : (
        <span>原卷第 {page} 页加载失败，暂时无法框选配图。可重试或切换到其他页。</span>
      )}
      {!showSourceViewer && narrowPane === 'editor' && (
        <Button size="sm" variant="secondary" onClick={() => {
          setShowSourceViewer(true);
          if (!window.matchMedia('(min-width: 1024px)').matches) setNarrowPane('viewer');
        }}>重试原卷</Button>
      )}
    </div>
  );

  return {
    page, setPage, showSourceViewer, narrowPane, setNarrowPane, onImageAvailability,
    unavailable: failed || checking, toggle, notice,
  };
}
