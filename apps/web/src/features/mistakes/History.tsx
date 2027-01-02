import { createPortal } from 'react-dom';
import { useLayoutEffect, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Link, useSearchParams } from 'react-router-dom';
import { api } from '@/lib/api';
import { parseIdParam, patchSearchParams } from '@/lib/urlState';
import { HistoryExportMenu } from './WorksheetExportMenu';
import { Select } from '@/components/ui/primitives';
import { CompositeQuestionView } from '@/components/CompositeQuestionView';
import { usePaperSources } from '../bank/catalog';
import { WorksheetPrintBody } from './WorksheetPrintBody';
import { masteryLabels } from '../review/decision';
import { isUnverifiedAiQuestion } from '../batches/batchRemediationHelpers';
import { schoolDay } from '../batches/desk/AssessmentFields';
import { countUndatedMistakes, groupAttempts, historyPaperIds, historyRows, historyTopics, reviewPeriods, reviewRange, sourceOf } from './assessment';

export function History() {
  const [params, setParams] = useSearchParams();
  const room = parseIdParam(params.get('classId'));
  const [selectionRoom, setSelectionRoom] = useState(room);
  const person = parseIdParam(params.get('studentId'));
  const [period, setPeriod] = useState('全部时间');
  const currentYear = Number(schoolDay().slice(0, 4));
  const [year, setYear] = useState(currentYear);
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const [source, setSource] = useState('全部');
  const [topic, setTopic] = useState('');
  const [preview, setPreview] = useState(false);
  const [includeAnswers, setIncludeAnswers] = useState(false);
  const [includeUndated, setIncludeUndated] = useState(false);
  const [checked, setChecked] = useState(new Set<string>());
  useLayoutEffect(() => {
    setChecked(previous => previous.size ? new Set<string>() : previous);
    setTopic('');
    setPreview(false);
  }, [room, person]);
  useLayoutEffect(() => {
    if (selectionRoom === room) return;
    setSelectionRoom(room);
    if (params.has('studentId')) patchSearchParams(setParams, { studentId: null });
  }, [room, selectionRoom, params, setParams]);

  const classes = useQuery({ queryKey: ['classes'], queryFn: api.listClasses });
  const cls = classes.data?.find((c) => c.id === room) ?? classes.data?.[0];
  const students = useQuery({
    queryKey: ['class', cls?.id, 'students'],
    queryFn: () => api.listClassStudents(cls!.id),
    enabled: !!cls,
  });
  const student = students.data?.find((s) => selectionRoom === room && s.id === person) ?? students.data?.[0];
  const history = useQuery({
    queryKey: ['class-student-mistakes', cls?.id, student?.id],
    queryFn: () => api.getClassStudentMistakes(cls!.id, student!.id),
    enabled: !!student,
  });
  const feed = useQuery({ queryKey: ['batches', 'report'], queryFn: api.listBatchSummaries });
  const rows = historyRows(history.data?.items ?? [], feed.data ?? []);
  const papers = usePaperSources(historyPaperIds(rows, feed.data ?? []));
  const answers = new Map<string, string>();
  const tags = new Map<string, string[]>();
  for (const paper of papers.data?.byId.values() ?? []) {
    const draft = paper.sourceKind === 'draft';
    for (const q of paper.questions) {
      const skipAns = draft || isUnverifiedAiQuestion(q);
      for (const id of [q.id, q.questionId]) {
        if (id && !skipAns && q.answerLatex) answers.set(id, q.answerLatex);
        if (id) tags.set(id, q.knowledgePoints);
      }
    }
  }
  const topicsOf = (row: (typeof rows)[number]) => historyTopics(row, tags);
  const topics = [...new Set(rows.flatMap(topicsOf))];
  const range = reviewRange(year, period, from, to);
  const includeUndatedActive = Boolean(range[0] || range[1]) && includeUndated;
  const invalidRange = period === '自定义日期' && (!from || !to || from >= to);
  const topicRows = rows.filter((r) => !topic || topicsOf(r).includes(topic));
  const groups = invalidRange ? [] : groupAttempts(topicRows, range, source, includeUndatedActive);
  const undatedSkipped = invalidRange ? 0 : countUndatedMistakes(topicRows, range, source);
  const selected = groups.filter(([key]) => checked.has(key));
  const name = student?.displayName || student?.username || '';
  const title = name + ' · 错题二刷练习卷';
  const error =
    classes.error ?? students.error ?? history.error ?? feed.error ?? papers.error;
  const printing = preview && selected.length > 0;
  useLayoutEffect(() => {
    if (!printing) return;
    document.body.classList.add('hb-printing-worksheet');
    return () => document.body.classList.remove('hb-printing-worksheet');
  }, [printing]);
  if (printing) {
    const items = selected.map(([, [q]]) => ({
      ...q, key: q.questionResultId, title: q.title || '第 ' + q.questionNo + ' 题',
      answerLatex: q.answerLatex || answers.get(q.paperQuestionId ?? '') || answers.get(q.questionId ?? ''),
      studentWrongLatex: undefined,
    }));
    const sheet = { heading: title, subtitle: '共 ' + items.length + ' 题 · 日期：____________', items, includeAnswers };
    return <div className="hb-stack">
      <div className="hb-between">
        <button className="hb-btn" onClick={() => setPreview(false)}>返回选题</button>
        <label><input type="checkbox" checked={includeAnswers}
          onChange={event => setIncludeAnswers(event.target.checked)} /> 附参考答案与解析页</label>
        <button className="hb-btn hb-primary" onClick={() => window.print()}>打印 / 另存为 A4 PDF</button>
      </div>
      <WorksheetPrintBody {...sheet} />
      {createPortal(<div className="print-only-worksheet"><WorksheetPrintBody {...sheet} isPrintPortal /></div>, document.body)}
    </div>;
  }
  return (
    <div className="hb-stack">
      <header className="hb-between">
        <div>
          <h1>个人历史错题本</h1>
          <div className="hb-note">按测评日期倒序　·　同题同版本合并计次</div>
        </div>
        <button className="hb-btn hb-primary" disabled={!selected.length} onClick={() => setPreview(true)}>
          A4 二刷卷预览 · {selected.length} 题
        </button>
        <HistoryExportMenu classId={cls?.id} name={name} selected={selected.map(([, [q]]) => q)}
          disabled={invalidRange || !students.data?.length}
          scope={{ className: cls?.name ?? '', period, range, source, topic, includeUndated: includeUndatedActive }} />
      </header>
      <div className="hb-panel hb-stack">
        <div className="hb-row">
          <Select
            key={cls ? 'classes' : 'empty-classes'}
            aria-label="班级"
            value={cls?.id ?? ''}
            className="w-44"
            options={(classes.data ?? []).map((c) => ({ label: c.name, value: c.id }))}
            onValueChange={(classId) => patchSearchParams(setParams, { classId, studentId: null })}
          />
          <Select
            key={student ? 'students-' + cls?.id : 'empty-students'}
            aria-label="学生"
            value={student?.id ?? ''}
            className="w-40"
            options={(students.data ?? []).map((s) => ({ label: s.displayName || s.username, value: s.id }))}
            onValueChange={(id) => patchSearchParams(setParams, { studentId: id })}
          />
          <Select
            aria-label="考点"
            value={topics.includes(topic) ? topic : ''}
            className="w-48"
            onValueChange={setTopic}
            options={[{ label: '全部考点', value: '' }, ...topics.map((t) => ({ label: t, value: t }))]}
          />
        </div>
        <div className="hb-facets">
          <span>校历复习窗口</span>
          {reviewPeriods.map((p) => (
            <button key={p} aria-pressed={period === p} onClick={() => { setPeriod(p); if (p === '全部时间') setIncludeUndated(false); }}>
              {p}
            </button>
          ))}
          {period === '自定义日期' ? (
            <>
              <input type="date" aria-label="开始日期" className="hb-field" value={from}
                onChange={(e) => setFrom(e.target.value)} />
              至
              <input type="date" aria-label="结束日期（不含）" className="hb-field" value={to}
                onChange={(e) => setTo(e.target.value)} />
              （不含结束日）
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
                      String(currentYear),
                      ...(feed.data ?? []).flatMap(b => b.classId === cls?.id &&
                        'assessmentDate' in b && typeof b.assessmentDate === 'string' ? [b.assessmentDate.slice(0, 4)] : []),
                      ...rows.flatMap((r) => (r.assessmentDate ? [r.assessmentDate.slice(0, 4)] : [])),
                    ]),
                  ].map((v) => ({ value: v, label: v + ' 年' }))}
                />
                <small>
                  {range[0]}（含）至 {range[1]}（不含）
                </small>
              </>
            )
          )}
        </div>
        <div className="hb-facets">
          <span>来源</span>
          {['全部', '作业+出门考', '作业', '出门考', '考试'].map((s) => (
            <button key={s} aria-pressed={source === s} onClick={() => setSource(s)}>
              {s}
            </button>
          ))}
          <small className="hb-note">缺少来源时按测评标题识别</small>
        </div>
      </div>
      {error && (
        <div role="alert" className="hb-risk">
          {error.message}
        </div>
      )}
      <div className="hb-between">
        <h2>
          {student?.displayName || student?.username}　{groups.length} 题 · {groups.reduce((n, [, list]) => n + list.length, 0)}{' '}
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
      {undatedSkipped > 0 && (
        <p role="status" className="hb-note">
          {includeUndatedActive ? <>已一并纳入 {undatedSkipped} 道未填测评日期的历史错题，<button type="button" className="hb-link" onClick={() => setIncludeUndated(false)}>仅看已标日期</button></> : <>另有 {undatedSkipped} 道未填测评日期的历史错题未计入当前校历窗口，<button type="button" className="hb-link" onClick={() => { setPeriod('全部时间'); setIncludeUndated(false); }}>切回「全部时间」</button>可一并查看或导出 <button type="button" className="hb-link" onClick={() => setIncludeUndated(true)}>一并纳入这 {undatedSkipped} 道无日期错题</button></>}
        </p>
      )}
      {!groups.length && (
        <p>
          {history.isLoading
            ? '正在读取错题…'
            : invalidRange
              ? '请填写起止日期，开始日期须早于结束日期'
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
                {q.questionVersion && (
                  <span className="hb-note" title={q.questionVersion}>
                    版本 {q.questionVersion.slice(0, 8)}
                  </span>
                )}
                {topicsOf(q).map((tag) => (
                  <span className="hb-tag" key={tag}>
                    {tag}
                  </span>
                ))}
              </div>
              <CompositeQuestionView
                {...q}
                figureImageUrl={q.figureImageUrl}
                showPartAnswers={false}
                questionId={q.questionId ?? undefined}
                paperQuestionId={q.paperQuestionId ?? undefined}
              />
              {list.map((item) => (
                <div className="hb-between hb-note" key={item.questionResultId}>
                  <span>
                    {item.assessmentDate || '待补日期'}　{sourceOf(item.batchTitle, item.assessmentSource)}
                    　·　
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
                    查看批改　{item.maxScore === 0 ? masteryLabels[item.verdict] : (item.score ?? '—') + ' / ' + item.maxScore} →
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
