import { useState } from 'react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { Link, useSearchParams } from 'react-router-dom';
import { Download } from 'lucide-react';
import { api } from '@/lib/api';
import { paperExportApi } from '@/lib/paperExportApi';
import { Select } from '@/components/ui/primitives';
import { CompositeQuestionView } from '@/components/CompositeQuestionView';
import { usePaperSources } from '../bank/catalog';
import { groupAttempts, reviewRange, sourceOf } from './assessment';

export function History() {
  const [params] = useSearchParams();
  const [room, setRoom] = useState(params.get('classId') ?? '');
  const [person, setPerson] = useState(params.get('studentId') ?? '');
  const [period, setPeriod] = useState('全部时间');
  const [year, setYear] = useState(new Date().getFullYear());
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const [source, setSource] = useState('全部');
  const [topic, setTopic] = useState('');
  const [checked, setChecked] = useState(new Set<string>());
  const classes = useQuery({ queryKey: ['classes'], queryFn: api.listClasses });
  const cls = classes.data?.find((c) => c.id === room) ?? classes.data?.[0];
  const students = useQuery({
    queryKey: ['class', cls?.id, 'students'],
    queryFn: () => api.listClassStudents(cls!.id),
    enabled: !!cls,
  });
  const student = students.data?.find((s) => s.id === person) ?? students.data?.[0];
  const history = useQuery({
    queryKey: ['class-student-mistakes', cls?.id, student?.id],
    queryFn: () => api.getClassStudentMistakes(cls!.id, student!.id),
    enabled: !!student,
  });
  const feed = useQuery({ queryKey: ['batches', 'report'], queryFn: api.listBatchSummaries });
  const assessments = new Map(feed.data?.map((batch) => [batch.id, batch.createdAt]));
  const rows = (history.data?.items ?? []).map((row) => ({
    ...row,
    createdAt: assessments.get(row.batchId) ?? row.createdAt,
  }));
  const batches = new Set(rows.map((row) => row.batchId));
  const ids = [
    ...new Set((feed.data ?? []).flatMap((b) => (b.paperId && batches.has(b.id) ? [b.paperId] : []))),
  ];
  const papers = usePaperSources(ids);
  const tags = new Map<string, string[]>();
  for (const paper of papers.data?.byId.values() ?? []) {
    for (const q of paper.questions) {
      tags.set(q.id, q.knowledgePoints);
      if (q.questionId) tags.set(q.questionId, q.knowledgePoints);
    }
  }
  const topicsOf = (row: (typeof rows)[number]) =>
    tags.get(row.paperQuestionId ?? '') ?? tags.get(row.questionId ?? '') ?? [];
  const topics = [...new Set(rows.flatMap(topicsOf))];
  const range = reviewRange(year, period, from, to);
  const groups = groupAttempts(
    rows.filter((r) => !topic || topicsOf(r).includes(topic)),
    range,
    source,
  );
  const selected = groups.filter(([key]) => checked.has(key));
  const download = useMutation({
    mutationFn: () =>
      paperExportApi.downloadWorksheetExport({
        title: student!.username + ' · 错题二刷练习卷',
        format: 'tex_zip',
        includeAnswers: false,
        questionResultIds: selected.map(([, attempts]) => attempts[0].questionResultId),
      }),
  });
  const error =
    classes.error ?? students.error ?? history.error ?? feed.error ?? papers.error ?? download.error;
  return (
    <div className="hb-stack">
      <header className="hb-between">
        <div>
          <h1>个人历史错题本</h1>
          <div className="hb-note">按测评时间倒序　·　同一标准题合并计次</div>
        </div>
        <button
          className="hb-btn hb-primary"
          disabled={!selected.length || download.isPending}
          onClick={() => download.mutate()}
        >
          <Download size={15} />
          导出无答案二刷卷 · {selected.length} 题
        </button>
      </header>
      <div className="hb-panel hb-stack">
        <div className="hb-row">
          <Select
            aria-label="班级"
            value={cls?.id ?? ''}
            className="w-44"
            options={(classes.data ?? []).map((c) => ({ label: c.name, value: c.id }))}
            onValueChange={(id) => {
              setRoom(id);
              setPerson('');
              setChecked(new Set());
              setTopic('');
            }}
          />
          <Select
            aria-label="学生"
            value={student?.id ?? ''}
            className="w-40"
            options={(students.data ?? []).map((s) => ({ label: s.username, value: s.id }))}
            onValueChange={(id) => {
              setPerson(id);
              setChecked(new Set());
              setTopic('');
            }}
          />
          <Select
            aria-label="考点"
            value={topic}
            className="w-48"
            onValueChange={setTopic}
            options={[{ label: '全部考点', value: '' }, ...topics.map((t) => ({ label: t, value: t }))]}
          />
        </div>
        <div className="hb-facets">
          <span>校历复习窗口</span>
          {['全部时间', '第四季度', '期中复习', '期末复习', '自定义日期'].map((p) => (
            <button key={p} aria-pressed={period === p} onClick={() => setPeriod(p)}>
              {p}
            </button>
          ))}
          {period === '自定义日期' ? (
            <>
              <input
                type="date"
                aria-label="开始日期"
                className="hb-field"
                value={from}
                onChange={(e) => setFrom(e.target.value)}
              />
              至
              <input
                type="date"
                aria-label="结束日期"
                className="hb-field"
                value={to}
                onChange={(e) => setTo(e.target.value)}
              />
            </>
          ) : (
            period !== '全部时间' && (
              <>
                <Select
                  aria-label="年份"
                  value={String(year)}
                  className="w-24"
                  onValueChange={(v) => setYear(Number(v))}
                  options={[
                    ...new Set([
                      String(year),
                      String(new Date().getFullYear()),
                      ...rows.map((r) => r.createdAt.slice(0, 4)),
                    ]),
                  ].map((v) => ({ value: v, label: v + ' 年' }))}
                />
                <small>{range.join(' — ')}</small>
              </>
            )
          )}
        </div>
        <div className="hb-facets">
          <span>来源</span>
          {['全部', '作业', '出门考'].map((s) => (
            <button key={s} aria-pressed={source === s} onClick={() => setSource(s)}>
              {s}
            </button>
          ))}
          <small className="hb-note">按测评标题中的「出门考」「出口测」识别</small>
        </div>
      </div>
      {error && (
        <div role="alert" className="hb-risk">
          {error.message}
        </div>
      )}
      <div className="hb-between">
        <h2>
          {student?.username}　{groups.length} 题 · {groups.reduce((n, [, list]) => n + list.length, 0)}{' '}
          次错误
        </h2>
        <button
          className="hb-link"
          disabled={!groups.length}
          onClick={() =>
            setChecked(new Set(selected.length === groups.length ? [] : groups.map(([key]) => key)))
          }
        >
          {selected.length && selected.length === groups.length ? '取消全选' : '全选当前范围'}
        </button>
      </div>
      {!groups.length && (
        <p>
          {history.isLoading
            ? '正在读取错题…'
            : range[0] && range[1] && range[0] > range[1]
              ? '开始日期应早于或等于结束日期'
              : '当前范围没有错题'}
        </p>
      )}
      {groups.map(([key, list], index) => {
        const q = list[0];
        return (
          <article className="hb-panel flex gap-4" key={key}>
            <input
              type="checkbox"
              className="mt-1"
              aria-label={'选入二刷卷第 ' + (index + 1) + ' 题'}
              checked={checked.has(key)}
              onChange={(e) => {
                const next = new Set(checked);
                if (e.target.checked) next.add(key);
                else next.delete(key);
                setChecked(next);
              }}
            />
            <div className="hb-stack flex-1 min-w-0">
              <div className="hb-row">
                <b>1 题 · {list.length} 次错误</b>
                {topicsOf(q).map((tag) => (
                  <span className="hb-tag" key={tag}>
                    {tag}
                  </span>
                ))}
              </div>
              <CompositeQuestionView
                {...q}
                questionId={q.questionId ?? undefined}
                paperQuestionId={q.paperQuestionId ?? undefined}
              />
              {list.map((item) => (
                <div className="hb-between hb-note" key={item.questionResultId}>
                  <span>
                    {new Date(item.createdAt).toLocaleDateString('zh-CN')}　{sourceOf(item.batchTitle)}　·　
                    {item.batchTitle} / 第 {item.questionNo} 题
                  </span>
                  <Link
                    className="hb-link"
                    to={
                      '/batches/' +
                      encodeURIComponent(item.batchId) +
                      '/submissions/' +
                      encodeURIComponent(item.submissionId) +
                      '?resultId=' +
                      encodeURIComponent(item.questionResultId)
                    }
                  >
                    查看批改　{item.score ?? '—'} / {item.maxScore} →
                  </Link>
                </div>
              ))}
            </div>
          </article>
        );
      })}
    </div>
  );
}
