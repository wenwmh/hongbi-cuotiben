import { useEffect, useRef, useState } from 'react';
import { ArrowRight } from 'lucide-react';
import type { Report, Workspace } from '../api/assessment';
import { VersionConflict, type AssessmentClient } from '../api/client';

function percent(rate: number | null | undefined) {
  return rate == null ? '暂无数据' : new Intl.NumberFormat('zh-CN', {
    style: 'percent', maximumFractionDigits: 1,
  }).format(rate);
}

export function ReportPaper({ report }: { report: Report }) {
  const qualitative = report.scoring_mode === 'mastery_only';
  const tags = [...report.weak_tags].sort((a, b) => b.mistakes - a.mistakes || b.people - a.people ||
    a.node_id.localeCompare(b.node_id, 'zh-CN'));
  const items = [...report.items].sort((a, b) => a.order_index - b.order_index);
  if (!report.applicable) return <p className="vn-empty">暂无数据，当前没有可统计的作答。</p>;

  return (
    <>
      <dl className="vn-metrics">
        <div><dt>适用人数</dt><dd>{report.applicable}<small> 人</small></dd></div>
        <div>
          <dt>{qualitative ? '班级正确率' : '班级均分'}</dt>
          <dd>{qualitative ? percent(report.correct_rate)
            : report.average_units == null ? '暂无数据' : (report.average_units / 100).toFixed(2)}</dd>
        </div>
        <div><dt>最薄弱考点</dt><dd>{tags[0]?.display_name ?? '暂无'}</dd></div>
      </dl>
      <div className="vn-analysis">
        <section>
          <h2>薄弱考点</h2>
          {tags.length === 0 && <p>暂无错题记录</p>}
          {tags.map(tag => (
            <div className="vn-bar" key={tag.node_id}>
              <span>{tag.display_name}</span><span>{tag.people} 人 · {tag.mistakes} 次</span>
              <meter min={0} max={Math.max(1, tags[0].mistakes)} value={tag.mistakes} aria-label={tag.display_name} />
            </div>
          ))}
        </section>
        <section>
          <h2>逐题正确率</h2>
          <table>
            <thead><tr><th>题序</th><th>适用人数</th><th>正确率</th></tr></thead>
            <tbody>
              {items.map(item => (
                <tr key={item.assessment_item_id}>
                  <td>{item.order_index}</td><td>{item.applicable}</td>
                  <td>{item.applicable ? percent(item.correct_rate) : '暂无数据'}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </section>
      </div>
    </>
  );
}

interface Props {
  data: Workspace;
  client: AssessmentClient;
  onReturn: () => void;
  onRefresh: () => Promise<void>;
}

export function AnalysisReport({ data, client, onReturn, onRefresh }: Props) {
  const [report, setReport] = useState<Report>();
  const [error, setError] = useState('');
  const [reload, setReload] = useState(0);
  const refreshing = useRef(false);

  function retry() {
    refreshing.current = false;
    setReload(previous => previous + 1);
  }
  const { input_revision: revision, collection_state: collection, report_state: state } = data;
  const blocked = data.cards.length > 0 || collection !== 'sealed' ||
    data.participants.some(p => !p.exemption && p.state !== 'graded');

  useEffect(() => {
    if (blocked) return;
    const controller = new AbortController();
    const signal = controller.signal;
    setError('');
    setReport(undefined);
    const load = state === 'ready' ? client.report(signal) : client.buildReport(revision, signal);
    load.then(next => {
      if (signal.aborted) return;
      if (next.input_revision !== revision) throw new VersionConflict();
      refreshing.current = false;
      setReport(next);
    }).catch(err => {
      if (signal.aborted) return;
      if (err instanceof VersionConflict) {
        setError('作答有更新，报告暂未就绪。');
        if (!refreshing.current) {
          refreshing.current = true;
          void onRefresh();
        }
      } else setError('暂时无法打开报告。');
    });
    return () => controller.abort();
  }, [client, revision, state, blocked, reload, onRefresh]);

  return (
    <div className="vn-sheet">
      <header>
        <h1>班级分析报告</h1>
        <button type="button" className="vn-primary" onClick={onReturn}>返还给学生 <ArrowRight size={16} /></button>
      </header>
      {blocked ? <p className="vn-empty">{collection !== 'sealed' ? '收件结束后可查看报告。' : '完成批改和核对后可查看报告。'}</p>
        : error ? <p className="vn-alert" role="alert">{error} <button type="button" onClick={retry}>重新查看</button></p>
        : report?.input_revision === revision ? <ReportPaper report={report} /> : <p role="status">正在整理班级作答…</p>}
    </div>
  );
}
