import { useEffect } from 'react';
import { useSearchParams } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { ContentSoftSwap } from '@/components/ui/motion';
import { cn } from '@/components/ui/utils';
import { api } from '@/lib/api';
import { parseBoolParam, parseEnumParam, parseIdParam, patchSearchParams } from '@/lib/urlState';
import { Bank } from '../bank/Bank';
import { PaperDeleteDialog } from './PaperDeletion';
import { WordImportDock } from './WordImportDock';
import { CreatePaperDialog } from './list/CreatePaperDialog';
import { PaperHeader } from './list/PaperHeader';
import { PaperList } from './list/PaperList';
import { PaperSearchResults } from './list/PaperSearchResults';
import { usePaperForm } from './list/usePaperForm';
import { usePaperLibrary } from './list/usePaperLibrary';
import { usePaperSearch } from './list/usePaperSearch';
import { useVisualUpload } from './list/useVisualUpload';
import { useWordImport } from './list/useWordImport';

const tabs = ['pool', 'builder', 'papers', 'search'] as const;

export function PapersPage() {
  const [searchParams, setSearchParams] = useSearchParams();
  const classId = parseIdParam(searchParams.get('classId'));
  const tab = parseEnumParam(searchParams.get('tab'), tabs, 'pool');
  const inBank = tab === 'pool' || tab === 'builder';
  const me = useQuery({ queryKey: ['me'], queryFn: api.me });
  const search = usePaperSearch(tab);
  const library = usePaperLibrary(tab, classId, search.removePaper);
  const form = usePaperForm(me.data?.prefs, !inBank);
  const upload = useVisualUpload(form, library);
  const word = useWordImport(form, library);
  const { setCreateOpen } = form;
  const create = () => setCreateOpen(true);

  useEffect(() => {
    if (tab !== 'papers' || !parseBoolParam(searchParams.get('create'))) return;
    setCreateOpen(true);
    patchSearchParams(setSearchParams, { create: null });
  }, [tab, searchParams, setSearchParams, setCreateOpen]);

  function setTab(next: 'search' | 'papers') {
    search.setSelectedQuestionId(null);
    patchSearchParams(setSearchParams, { tab: next });
  }

  return (
    <div className="flex h-full flex-col overflow-hidden bg-[var(--bg-canvas)]">
      {!inBank && (
        <PaperHeader library={library} search={search} tab={tab} setTab={setTab} create={create} />
      )}
      <div className="flex-1 overflow-y-auto">
        <div className="mx-auto w-full max-w-[1120px] px-4 pt-4 sm:px-6 sm:pt-5">
          <WordImportDock {...word.dock} />
        </div>
        <ContentSoftSwap
          swapKey={inBank ? 'pool' : tab}
          className={cn('mx-auto w-full px-4 pb-4 sm:px-6 sm:pb-5', inBank ? 'max-w-[1360px]' : 'max-w-[1120px]')}
        >
          {inBank ? (
            me.isLoading ? <p>正在读取题库…</p> : (
              <Bank key={me.data?.id} userId={me.data?.id} upload={create}
                papers={library.papers} initialQuery={search.searchInput} />
            )
          ) : tab === 'papers' ? (
            <PaperList library={library} create={create} />
          ) : (
            <PaperSearchResults library={library} search={search} />
          )}
        </ContentSoftSwap>
      </div>
      <CreatePaperDialog form={form} upload={upload} word={word} />
      <PaperDeleteDialog deletion={library.deletion} />
    </div>
  );
}
