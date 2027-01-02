import { useSearchParams } from 'react-router-dom';
import { SegmentedControl } from '@/components/ui/segmented-control';
import { Report } from './Report';
import { History } from './History';
import { MistakeLibrary } from './workspace/MistakeLibrary';

import '../bank/workspace.css';
import './reports.css';

export { normalizeStemFingerprint, clusterMistakes, formatClusterStudentsSummary, hasMistakeFigure, buildMistakeSourceHref, buildWorksheetMarkdown, buildWorksheetTex, type MistakeCluster, type MistakeSortBy } from './clusters';

export function MistakesPage() {
  const [params, setParams] = useSearchParams();
  const view = params.get('view');
  const active = view === 'history' || view === 'report' ? view : 'library';
  return (
    <div className="print-flow flex h-full min-h-0 flex-col">
      <nav className="hb-mistakes-nav no-print" aria-label="讲评与错题">
        <SegmentedControl
          aria-label="切换错题视图"
          size="md"
          value={active}
          options={[
            { value: 'library', label: '共性错题库' },
            { value: 'report', label: '讲评报告' },
            { value: 'history', label: '个人历史错题本' },
          ]}
          onValueChange={(value) => {
            const next = new URLSearchParams(params);
            if (value === 'library') next.delete('view');
            else next.set('view', value);
            setParams(next);
          }}
        />
      </nav>
      {active === 'library' ? <MistakeLibrary /> : (
        <main className="hb-work hb-reports print-flow">
          <div className={active === 'history' ? 'hb-history-shell hb-stack' : 'hb-stack'}>
            {active === 'report' ? <Report /> : <History />}
          </div>
        </main>
      )}
    </div>
  );
}
