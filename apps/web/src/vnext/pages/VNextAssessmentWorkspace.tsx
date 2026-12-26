import { useCallback, useMemo } from 'react';
import { Link, useParams } from 'react-router-dom';
import { ArrowLeft, Undo2 } from 'lucide-react';
import { vnext, type AssessmentClient } from '../api/client';
import { DecisionCardDeck } from '../components/DecisionCardDeck';
import { toReviewCard } from '../components/decisions';
import { AnalysisReport } from './AnalysisReport';
import { ManualReview } from './ManualReview';
import { ReturnsPanel } from './ReturnsPanel';
import { nextGrade, useAssessment, type View } from './useAssessment';
import '../styles/workspace.css';

const views: [View, string][] = [
  ['review', '待裁决'], ['report', '分析报告'], ['returns', '名单与收发'],
];

export function VNextAssessmentWorkspace({ client }: { client: AssessmentClient }) {
  const { data, failed, busy, view, total, notice, undo, setView, refresh, decide, change } = useAssessment(client);
  const refreshReport = useCallback(() => refresh('update'), [refresh]);
  const cards = data?.cards.map(c => toReviewCard(c, data)) ?? [];
  const grade = data && !cards.length && nextGrade(data);

  return (
    <main className="vn-workspace teacher-assessment">
      <header className="vn-toolbar">
        <div>
          {undo && view === 'review'
            ? <button type="button" aria-label="撤销" disabled={busy} onClick={() => void change('undo', undo)}>
                <Undo2 size={16} /><span>撤销</span>
              </button>
            : <Link to="/assessments" aria-label="返回阅卷列表"><ArrowLeft size={18} /></Link>}
          <strong>测评工作台</strong>
        </div>
        <nav aria-label="测评视图">
          {views.map(([key, text]) => {
            const title = key === 'review' && data ? `${text} (${cards.length})` : text;
            return view === key ? <span key={key} aria-current="page">{title}</span> :
              <button type="button" key={key} disabled={busy || !data} onClick={() => setView(key)}>{title}</button>;
          })}
        </nav>
        {undo && view !== 'review' && (
          <button type="button" aria-label="撤销判分" disabled={busy} onClick={() => void change('undo', undo)}>
            <Undo2 size={16} /><span>撤销判分</span>
          </button>
        )}
      </header>
      {notice && <p role="status" className="vn-notice">{notice}</p>}
      {failed && <div role="alert" className="vn-alert">
        暂时无法打开这份测评。<button type="button" onClick={() => void refresh('open')}>重新打开</button>
      </div>}
      {!failed && !data && <p className="vn-empty" role="status">正在打开测评…</p>}
      {data && view === 'review' && (
        cards.length ? <DecisionCardDeck cards={cards} total={total} loadPage={client.evidence} disabled={busy}
          onDecide={decide} onConflict={() => refresh('cardConflict')} /> :
        grade ? <ManualReview key={JSON.stringify([grade.person.attempt_id, grade.leaf.scoring_leaf_id, grade.version])}
          client={client} {...grade} change={change} busy={busy} /> :
        <div className="vn-empty">暂无待裁决项</div>
      )}
      {data && view === 'report' && <AnalysisReport data={data} client={client}
        onRefresh={refreshReport} onReturn={() => setView('returns')} />}
      {data && view === 'returns' && <ReturnsPanel data={data} change={change} busy={busy} />}
    </main>
  );
}

export function Component() {
  const { assessmentId } = useParams();
  const client = useMemo(() => assessmentId && vnext.assessment(assessmentId), [assessmentId]);
  return client ? <VNextAssessmentWorkspace key={assessmentId} client={client} /> : <p>找不到这份测评。</p>;
}
