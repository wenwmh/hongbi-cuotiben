import { AlertTriangle, Link2 } from 'lucide-react';
import { Badge, Button } from '@/components/ui/primitives';
import { patchSearchParams } from '@/lib/urlState';
import { useToast } from '@/app/providers';
import type { useMistakeFilters } from './useMistakeFilters';
import type { useMistakeEntry } from './useMistakeEntry';

export function SimilarQuestions({ filters, entry }: {
  filters: ReturnType<typeof useMistakeFilters>;
  entry: ReturnType<typeof useMistakeEntry>;
}) {
  const { push } = useToast();
  const {
    setSearchParams, setImageSearchState, setNarrowPane, pendingDeepLinkRef, consumedDeepLinkRef,
    searchRequestSeqRef,
  } = filters;
  const {
    setNewMistakeOpen, mLinkedPaperQuestionId, setMLinkedPaperQuestionId, mRecognized,
    resetNewMistakeDraft,
  } = entry;
  return (
    <>
      {/* 相似错题防重提醒 */}
      {mRecognized && mRecognized.similarMistakes.length > 0 && (
        <div
          role="status"
          data-slot="mistake-duplicate-warning"
          className="rounded-[6px] border border-[var(--verdict-review-border)] bg-[var(--verdict-review-tint)] p-3 text-xs text-[var(--ink-primary)] space-y-1.5"
        >
          <div className="flex items-center gap-1.5 font-semibold text-[var(--verdict-review)]">
            <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
            <span>高频错题已有 {mRecognized.similarMistakes.length} 道相似错题，可直接查看避免重复录入</span>
          </div>
          <ul className="divide-y divide-[var(--verdict-review-border)]">
            {mRecognized.similarMistakes.map((item) => (
              <li
                key={item.id}
                className="flex flex-wrap items-center justify-between gap-2 py-1.5 text-xs"
              >
                <div className="min-w-0 flex-1">
                  <span className="font-semibold text-[var(--ink-primary)]">{item.title}</span>
                  <span className="ml-2 inline-block whitespace-nowrap font-mono-data text-xs text-[var(--verdict-review)]">
                    相似度 {item.score}%
                  </span>
                </div>
                <Button
                  size="sm"
                  variant="ghost"
                  className="h-6 px-2 text-xs text-[var(--brand-ink)]"
                  onClick={() => {
                    searchRequestSeqRef.current += 1;
                    consumedDeepLinkRef.current = null;
                    pendingDeepLinkRef.current = `id:${item.id}`;
                    setNewMistakeOpen(false);
                    resetNewMistakeDraft();
                    setImageSearchState(null);
                    patchSearchParams(setSearchParams, {
                      q: null,
                      classId: null,
                      studentId: null,
                      topic: null,
                      fav: null,
                      mistakeId: null,
                      questionResultId: null,
                      id: item.id,
                    });
                    setNarrowPane('detail');
                    push(`已跳转到已有错题「${item.title}」`, 'info');
                  }}
                >
                  跳转查看已有错题
                </Button>
              </li>
            ))}
          </ul>
        </div>
      )}

      {/* 命中题库原题提示 */}
      {mRecognized && mRecognized.similarPaperQuestions.length > 0 && (
        <div
          role="status"
          data-slot="mistake-paper-match-bar"
          className="rounded-[6px] border border-[var(--verdict-info-border)] bg-[var(--verdict-info-tint)] p-3 text-xs space-y-1.5"
        >
          <div className="flex items-center justify-between gap-2">
            <span className="font-semibold text-[var(--verdict-info)]">
              命中 {mRecognized.similarPaperQuestions.length} 道题库原题，可一键关联
            </span>
            {mLinkedPaperQuestionId && <Badge tone="info">已关联题库原题</Badge>}
          </div>
          <ul className="divide-y divide-[var(--verdict-info-border)]">
            {mRecognized.similarPaperQuestions.map((item) => {
              const linked = mLinkedPaperQuestionId === item.id;
              return (
                <li
                  key={item.id}
                  className="flex flex-wrap items-center justify-between gap-2 py-1.5 text-xs"
                >
                  <div className="min-w-0 flex-1 truncate">
                    <span className="font-semibold text-[var(--ink-primary)]">
                      {item.paperTitle} · 第 {item.no} 题
                    </span>
                    <span className="ml-2 inline-block whitespace-nowrap font-mono-data text-xs text-[var(--ink-muted)]">
                      相似度 {item.score}%
                    </span>
                  </div>
                  <Button
                    size="sm"
                    variant={linked ? 'secondary' : 'ghost'}
                    className="h-6 px-2 text-xs"
                    onClick={() =>
                      setMLinkedPaperQuestionId((cur) => (cur === item.id ? null : item.id))
                    }
                  >
                    <Link2 className="h-3 w-3" />
                    {linked ? '已关联（点击取消）' : '关联题库原题'}
                  </Button>
                </li>
              );
            })}
          </ul>
        </div>
      )}
    </>
  );
}
