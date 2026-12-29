import { cn } from '@/components/ui/utils';
import { MistakeListHeader } from './MistakeListHeader';
import { MistakeFilters } from './MistakeFilters';
import { SelectionSummary } from './SelectionSummary';
import { MistakeList } from './MistakeList';
import { MistakeBulkActions } from './MistakeBulkActions';
import { SelectedMistake } from './SelectedMistake';
import { BulkDialogs } from './BulkDialogs';
import { MistakeWorksheetDrawer } from './MistakeWorksheetDrawer';
import { NewMistakeDialog } from './NewMistakeDialog';
import { TopicDialogs } from './TopicDialogs';
import { DeleteMistakeDialog } from './DeleteMistakeDialog';
import { useMistakeFilters } from './useMistakeFilters';
import { useMistakeSearch } from './useMistakeSearch';
import { useMistakeSelection } from './useMistakeSelection';
import { useMistakeFocus } from './useMistakeFocus';
import { useMistakeWorksheet } from './useMistakeWorksheet';
import { useMistakeEntry } from './useMistakeEntry';
import { useTopicEditor } from './useTopicEditor';
import { useMistakeDeletion } from './useMistakeDeletion';

export function MistakeLibrary() {
  const filters = useMistakeFilters();
  const search = useMistakeSearch({ filters });

  const selection = useMistakeSelection({ filters, search });

  const focus = useMistakeFocus({ filters, search });

  const worksheet = useMistakeWorksheet({ filters, search, selection });

  const entry = useMistakeEntry({ filters });

  const topicsEditor = useTopicEditor();
  const deletion = useMistakeDeletion({ filters, selection });

  const { effectiveNarrowPane } = focus;
  return (
    <div
      className="print-flow flex h-full w-full justify-center overflow-hidden bg-[var(--bg-canvas)]"
      data-narrow-pane={effectiveNarrowPane}
    >
      <div
        data-slot="mistakes-centered-desk"
        className="print-flow mx-auto flex h-full w-full max-w-[1120px] overflow-hidden lg:px-6"
      >
        <div className="print-flow flex h-full w-full overflow-hidden lg:border-x lg:border-[var(--border-default)]">
          {/* 左栏：班级高频错题目录与筛选 */}
          <aside
            data-slot="mistakes-list-pane"
            className={cn(
              'print-flow w-full shrink-0 flex-col border-r border-[var(--border-default)] bg-[var(--bg-surface)] lg:w-[360px]',
              effectiveNarrowPane === 'detail' ? 'hidden lg:flex' : 'flex',
            )}
          >
            <MistakeListHeader
              filters={filters}
              search={search}
              worksheet={worksheet}
              entry={entry}
              topicsEditor={topicsEditor}
            />
            <MistakeFilters
              filters={filters}
              search={search}
              topicsEditor={topicsEditor}
              deletion={deletion}
            />
            <SelectionSummary filters={filters} search={search} selection={selection} />
            <MistakeList
              filters={filters}
              search={search}
              selection={selection}
              focus={focus}
            />
            <MistakeBulkActions filters={filters} selection={selection} worksheet={worksheet} />
          </aside>
          <SelectedMistake
            filters={filters}
            search={search}
            selection={selection}
            focus={focus}
            worksheet={worksheet}
            entry={entry}
            deletion={deletion}
          />
        </div>
      </div>
      <BulkDialogs selection={selection} />
      <MistakeWorksheetDrawer worksheet={worksheet} />
      <NewMistakeDialog filters={filters} entry={entry} />
      <TopicDialogs topicsEditor={topicsEditor} />
      <DeleteMistakeDialog deletion={deletion} />
    </div>
  );
}
