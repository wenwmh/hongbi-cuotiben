import { useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { BarChart3, Printer } from 'lucide-react';
import { Select } from '@/components/ui/primitives';
import { api } from '@/lib/api';
import { percentage, summarize } from './assessment';

export function Report() {
  const [params] = useSearchParams();
  const [choice, setChoice] = useState(params.get('batchId') ?? '');
  const feed = useQuery({ queryKey: ['batches', 'report'], queryFn: api.listBatchSummaries });
  const batches = (feed.data ?? []).filter((b) => b.counts.done > 0);
  const batch = batches.find((b) => b.id === choice) ?? batches[0];
  const stats = useQuery({
    queryKey: ['batch', batch?.id, 'stats'],
    queryFn: () => api.getBatchStats(batch.id),
    enabled: !!batch,
  });
  const paper = useQuery({
    queryKey: ['paper', batch?.paperId],
    queryFn: () => api.getPaper(batch.paperId!),
    enabled: !!batch?.paperId,
  });
  const data = summarize(stats.data ?? [], paper.data?.questions ?? []);
  const weak = data.rows.filter((r) => r.missed).sort((a, b) => b.missed - a.missed);
  const topics = [...data.topics]
    .filter(([, t]) => t.count)
    .sort(([, a], [, b]) => b.missed / b.count - a.missed / a.count);
  const error = feed.error ?? stats.error ?? paper.error;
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
              onValueChange={setChoice}
              options={batches.map((b) => ({ value: b.id, label: b.title }))}
            />
          )}
          <button className="hb-btn" disabled={!data.count} onClick={() => window.print()}>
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
      {error && <p role="alert">读取讲评数据失败 · {error.message}</p>}
      {feed.isLoading || stats.isLoading ? (
        <p>正在读取成绩…</p>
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
                {data.count - data.missed} 次满分 / {data.count} 次有效判分　·　按答卷去重，排除待判题次
              </span>
            </div>
            {data.rows.some((r) => r.truncated) && (
              <p className="hb-risk">接口仅返回部分样本，以上统计限于已返回的题次。</p>
            )}
            <div className="hb-bars">
              {data.rows.map((r) => {
                const value = percentage(r.count - r.missed, r.count);
                return (
                  <div key={r.no} title={'第 ' + r.no + ' 题 · ' + r.missed + ' 人未满分'}>
                    <span>{value}</span>
                    <div>
                      <i style={{ height: r.count ? value : '0%' }} data-risk={r.missed > r.count * 0.3} />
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
                <span className="hb-note">未满分人数 / 适用人数</span>
              </div>
              {weak.length === 0 && '全部满分'}
              {weak.map((r) => (
                <div key={r.no}>
                  <div className="hb-between">
                    <b>
                      第 {r.no} 题　{r.tags.join(' · ')}
                    </b>
                    <span>
                      {r.missed} / {r.count} 人
                    </span>
                  </div>
                  <div className="hb-meter mt-2">
                    <i
                      data-risk={r.missed >= 0.3 * r.count}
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
                      data-risk={t.missed >= 0.3 * t.count}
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
