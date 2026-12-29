import { Pencil, Trash2 } from 'lucide-react';
import { cn } from '@/components/ui/utils';
import { patchSearchParams } from '@/lib/urlState';
import type { useMistakeFilters } from './useMistakeFilters';
import type { useTopicEditor } from './useTopicEditor';
import type { useMistakeDeletion } from './useMistakeDeletion';

export function TopicFilters({ filters, topicsEditor, deletion }: {
  filters: ReturnType<typeof useMistakeFilters>;
  topicsEditor: ReturnType<typeof useTopicEditor>;
  deletion: ReturnType<typeof useMistakeDeletion>;
}) {
  const {
    setSearchParams, favoriteOnly, setImageSearchState, searchRequestSeqRef, resetFocusAndScroll,
    setSelectedTopicId, topics, selectedTopicId, selectedTopic,
  } = filters;
  const { setRenameTopic, setRenameTopicText, setRenameTopicFieldError, setRenameTopicFormError } = topicsEditor;
  const { deleteTriggerRef, setDeleteTarget, setDeleteError } = deletion;
  return (
    <>
      {topics.length > 0 && (
        <div className="space-y-1.5 pt-0.5">
          <div className="flex flex-wrap items-center gap-1.5">
            <button
              type="button"
              aria-pressed={!selectedTopicId && !favoriteOnly}
              onClick={() => {
                searchRequestSeqRef.current += 1;
                setImageSearchState(null);
                resetFocusAndScroll();
                patchSearchParams(setSearchParams, {
                  topic: null,
                  fav: null,
                  id: null,
                  mistakeId: null,
                  questionResultId: null,
                });
              }}
              className={cn(
                'rounded-[3px] border px-2.5 py-0.5 max-sm:min-h-[40px] text-xs font-medium transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--brand)]',
                !selectedTopicId && !favoriteOnly
                  ? 'border-[var(--ink-primary)] bg-[var(--ink-primary)] text-white'
                  : 'border-[var(--border-default)] bg-[var(--bg-surface)] text-[var(--ink-secondary)] hover:text-[var(--ink-primary)]',
              )}
            >
              全部专题
            </button>
            {topics.map((t) => {
              const isSelected = selectedTopicId === t.id;
              return (
                <button
                  key={t.id}
                  type="button"
                  aria-pressed={isSelected}
                  onClick={() => setSelectedTopicId(isSelected ? null : t.id)}
                  className={cn(
                    'rounded-[3px] border px-2.5 py-0.5 max-sm:min-h-[40px] text-xs font-medium transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--brand)]',
                    isSelected
                      ? 'border-[var(--ink-primary)] bg-[var(--ink-primary)] text-white'
                      : 'border-[var(--border-default)] bg-[var(--bg-surface)] text-[var(--ink-secondary)] hover:text-[var(--ink-primary)]',
                  )}
                >
                  {t.title}
                </button>
              );
            })}
          </div>
          {selectedTopic && (
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-[4px] border border-[var(--border-default)] bg-[var(--bg-subtle)] px-2.5 py-1 text-xs">
              <span className="truncate text-[var(--ink-secondary)]">
                专题「<strong className="font-medium text-[var(--ink-primary)]">{selectedTopic.title}</strong>」
              </span>
              <div className="flex items-center gap-1">
                <button
                  type="button"
                  aria-label={`重命名专题 ${selectedTopic.title}`}
                  onClick={() => {
                    setRenameTopic(selectedTopic);
                    setRenameTopicText(selectedTopic.title);
                    setRenameTopicFieldError(undefined);
                    setRenameTopicFormError(undefined);
                  }}
                  className="inline-flex items-center gap-1 rounded-[3px] px-2 py-0.5 max-sm:min-h-[40px] max-sm:min-w-[40px] justify-center font-medium text-[var(--ink-secondary)] hover:bg-[var(--bg-surface)] hover:text-[var(--ink-primary)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--brand)] cursor-pointer"
                >
                  <Pencil className="h-3 w-3" aria-hidden="true" />
                  <span>重命名</span>
                </button>
                <button
                  type="button"
                  aria-label={`删除专题 ${selectedTopic.title}`}
                  onClick={(event) => {
                    deleteTriggerRef.current = event.currentTarget;
                    setDeleteError(undefined);
                    setDeleteTarget({ kind: 'topic', item: selectedTopic });
                  }}
                  className="inline-flex items-center gap-1 rounded-[3px] px-2 py-0.5 max-sm:min-h-[40px] max-sm:min-w-[40px] justify-center font-medium text-[var(--verdict-wrong)] hover:bg-[var(--bg-surface)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--brand)] cursor-pointer"
                >
                  <Trash2 className="h-3 w-3" aria-hidden="true" />
                  <span>删除</span>
                </button>
              </div>
            </div>
          )}
        </div>
      )}
    </>
  );
}
