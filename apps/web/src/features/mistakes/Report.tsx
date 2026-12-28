import { Link, useSearchParams } from 'react-router-dom';
import { skipToken, useQuery } from '@tanstack/react-query';
import { BarChart3, Printer } from 'lucide-react';
import { Select } from '@/components/ui/primitives';
import { api } from '@/lib/api';
import { parseIdParam, patchSearchParams } from '@/lib/urlState';
import { percentage } from './assessment';
import {
  blockerLabels, blockerPath, isReportRisk, loadReport, reportNumber, reportSummary, selectReportBatch,
} from './reportData';

export function Report() {
  const [params, setParams] = useSearchParams();
  const classId = parseIdParam(params.get('classId'));
  const choice = parseIdParam(params.get('batchId'));
  const feed = useQuery({ queryKey: ['batches', 'report'], queryFn: api.listBatchSummaries });
  const batches = (feed.data ?? []).filter((b) => !classId || b.classId === classId);
  const batch = selectReportBatch(batches, choice);
  const reportBatch = batch?.counts.total === 0 ? undefined : batch;
  const report = useQuery({
    queryKey: ['batch', reportBatch?.id, 'report', 'class-view'],
    queryFn: reportBatch ? ({ signal }) => loadReport(reportBatch.id, signal) : skipToken,
    retry: false,
  });
  const paper = useQuery({
    queryKey: ['paper', batch?.paperId],
    queryFn: () => api.getPaper(batch.paperId!),
    enabled: !!batch?.paperId && report.isSuccess && !report.data.blockers,
  });
  const blockers = report.data?.blockers;
  const data = reportSummary(report.data, paper.data?.questions ?? []);
  const weak = data.rows.filter((r) => r.affected).sort((a, b) => b.affected - a.affected);
  const topics = [...data.topics]
    .filter(([, t]) => t.count)
    .sort(([, a], [, b]) => b.missed / b.count - a.missed / a.count);
  const error = feed.error ?? report.error;
  return (
    <div className="hb-stack">
      <header className="hb-between">
        <div>
          <h1>班级讲评报告</h1>
          <div className="hb-note">仅教师可见　/　返还与开放答案分离</div>
        </div>
        <div className="hb-row no-print">
          {batch && (
            <Select
              aria-label="讲评作业"
              className="w-64 max-w-full"
              value={batch.id}
              onValueChange={(batchId) => patchSearchParams(setParams, { batchId })}
              options={batches.map((b) => ({ value: b.id, label: b.title }))}
            />
          )}
          <button
            className="hb-btn"
            disabled={!!error || report.isFetching || !data.count}
            onClick={() => window.print()}
          >
            <Printer size={15} />
            打印讲评单
          </button>
          {batch && (
            <Link
              className="hb-btn hb-primary"
              to={'/batches/' + encodeURIComponent(batch.id) + '?tab=stats'}
            >
              返还与答案设置 →
            </Link>
          )}
        </div>
      </header>
      {error ? (
        <p role="alert">
          读取讲评数据失败 · {error.message}
          <button className="hb-link" onClick={() => void (feed.error ? feed.refetch() : report.refetch())}>
            重试
          </button>
        </p>
      ) : feed.isLoading || report.isFetching ? (
        <p>正在读取成绩…</p>
      ) : batch && !reportBatch ? (
        <section className="hb-panel hb-between">
          <h2>尚未收到答卷</h2>
          <Link className="hb-link" to={'/batches/' + encodeURIComponent(batch.id)}>前往批次收卷 →</Link>
          <button className="hb-btn" disabled={feed.isFetching} onClick={() => void feed.refetch()}>
            重新检查
          </button>
        </section>
      ) : blockers && batch ? (
        <section className="hb-panel hb-stack" role="alert">
          <div className="hb-between">
            <h2>讲评报告暂不可生成</h2>
            <button className="hb-btn" onClick={() => void report.refetch()}>
              重新检查
            </button>
          </div>
          {blockers.map((item, index) => (
            <Link className="hb-between" key={item.resultId || index} to={blockerPath(batch.id, item)}>
              <span>
                <b className="hb-tag hb-warn">{blockerLabels[item.reviewState] ?? '待处理'}</b>　{item.label}
                {item.questionNo && ' · 第 ' + reportNumber(item.questionNo) + ' 题'}
              </span>
              <span className="hb-link">去处理 →</span>
            </Link>
          ))}
          {!blockers.length && (
            <Link to={'/batches/' + encodeURIComponent(batch.id)}>前往批次查看待处理项 →</Link>
          )}
        </section>
      ) : !data.count ? (
        <p>暂无已判分题次</p>
      ) : (
        <>
          <section className="hb-panel hb-kpis">
            {[
              ['适用人数', data.students + ' 人'],
              ['全卷满分题次占比', percentage(data.count - data.missed, data.count)],
              ['有效题次', data.count],
              ['未满分题次', data.missed],
            ].map(([name, value]) => (
              <div key={name}>
                <span className="hb-note">{name}</span>
                <strong>{value}</strong>
              </div>
            ))}
          </section>
          <div className="hb-panel hb-stack">
            <div className="hb-between">
              <h2 className="hb-row">
                <BarChart3 size={18} />
                逐题满分率
              </h2>
              <span className="hb-note">
                {data.count - data.missed} 次满分 / {data.count} 次有效判分　·　按有效题次加权
              </span>
            </div>
            {data.rows.some((r) => r.truncated) && (
              <p className="hb-risk">接口仅返回部分样本，以上统计限于已返回的题次。</p>
            )}
            <div className="hb-bars">
              {data.rows.map((r) => {
                const value = percentage(r.count - r.missed, r.count);
                return (
                  <div key={r.no} title={'第 ' + r.no + ' 题 · ' + r.affected + ' 人未满分'}>
                    <span>{value}</span>
                    <div>
                      <i style={{ height: r.count ? value : '0%' }} data-risk={isReportRisk(r)} />
                    </div>
                    <b>{r.no}</b>
                  </div>
                );
              })}
            </div>
          </div>
          <div className="hb-dual">
            <section className="hb-panel hb-stack">
              <div className="hb-between">
                <h2>重点题目</h2>
                <span className="hb-note">未满分人数 / 适用题次</span>
              </div>
              {weak.length === 0 && '全部满分'}
              {weak.map((r) => (
                <div key={r.no}>
                  <div className="hb-between">
                    <b>
                      第 {r.no} 题　{r.tags.join(' · ')}
                    </b>
                    <span>
                      {r.affected} 人 / {r.count} 次
                    </span>
                  </div>
                  <div className="hb-meter mt-2">
                    <i
                      data-risk={isReportRisk(r)}
                      style={{ width: percentage(r.missed, r.count) }}
                    />
                  </div>
                </div>
              ))}
            </section>
            <section className="hb-panel hb-stack">
              <div className="hb-between">
                <h2>考点错误率</h2>
                <span className="hb-note">未满分题次 / 有效题次</span>
              </div>
              {!topics.length && '暂无关联考点'}
              {topics.map(([tag, t]) => (
                <div className="hb-topic" key={tag}>
                  <span>{tag}</span>
                  <div className="hb-meter">
                    <i
                      data-risk={isReportRisk(t)}
                      style={{ width: percentage(t.missed, t.count) }}
                    />
                  </div>
                  <span>
                    {t.missed}/{t.count}　<b>{percentage(t.missed, t.count)}</b>
                  </span>
                </div>
              ))}
            </section>
          </div>
        </>
      )}
    </div>
  );
}
