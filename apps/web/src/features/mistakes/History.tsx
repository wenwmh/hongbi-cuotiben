import { createPortal } from 'react-dom';
import { useLayoutEffect, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Link, useSearchParams } from 'react-router-dom';
import { AlertCircle, ArrowRight, FileCheck2 } from 'lucide-react';
import { api } from '@/lib/api';
import { parseIdParam, patchSearchParams } from '@/lib/urlState';
import { Button, EmptyState } from '@/components/ui/primitives';
import { PageHeader } from '@/components/ui/page-header';
import { Checkbox } from '@/components/ui/controls';
import { usePaperSources } from '../bank/catalog';
import { isUnverifiedAiQuestion } from '../batches/batchRemediationHelpers';
import { schoolDay } from '../batches/desk/AssessmentFields';
import { HistoryExportMenu } from './WorksheetExportMenu';
import { WorksheetPrintBody } from './WorksheetPrintBody';
import { HistoryRoster, type PendingBatchInfo } from './HistoryRoster';
import { HistoryFilterBar } from './HistoryFilterBar';
import { HistoryCard } from './HistoryCard';
import {
  countUndatedMistakes, formatSourceFilterLabel, groupAttempts, historyPaperIds,
  historyRows, historyTimeWindowOptions, historyTopics, historyWindowRange,
  type HistoryDiagnostics, type HistoryTimeWindow,
} from './assessment';

export function History() {
  const [params, setParams] = useSearchParams();
  const room = parseIdParam(params.get('classId'));
  const [selectionRoom, setSelectionRoom] = useState(room);
  const person = parseIdParam(params.get('studentId'));
  const [timeWindow, setTimeWindow] = useState<HistoryTimeWindow>('all');
  const today = schoolDay();
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const [selectedSources, setSelectedSources] = useState<string[]>([]);
  const [selectedTopics, setSelectedTopics] = useState<string[]>([]);
  const [repeatOnly, setRepeatOnly] = useState(false);
  const [preview, setPreview] = useState(false);
  const [includeAnswers, setIncludeAnswers] = useState(false);
  const [includeUndated, setIncludeUndated] = useState(false);
  const [checked, setChecked] = useState(new Set<string>());

  useLayoutEffect(() => {
    setChecked((prev) => (prev.size ? new Set<string>() : prev));
    setSelectedTopics([]);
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

  const diagnostics = (history.data as { diagnostics?: HistoryDiagnostics } | undefined)?.diagnostics;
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

  const topicsOfRow = (row: (typeof rows)[number]) => historyTopics(row, tags);
  const topics = [...new Set(rows.flatMap(topicsOfRow))];
  const range = historyWindowRange(today, timeWindow, from, to);
  const periodLabel = historyTimeWindowOptions.find((o) => o.value === timeWindow)?.label ?? '全部时间';
  const includeUndatedActive = Boolean(range[0] || range[1]) && includeUndated;
  const invalidRange = timeWindow === 'custom' && (!from || !to || from >= to);
  const topicRows = selectedTopics.length ? rows.filter((r) => topicsOfRow(r).some((t) => selectedTopics.includes(t))) : rows;
  const baseGroups = invalidRange ? [] : groupAttempts(topicRows, range, selectedSources, includeUndatedActive);
  const groups = repeatOnly ? baseGroups.filter(([, list]) => list.length >= 2) : baseGroups;
  const totalAttempts = groups.reduce((n, [, list]) => n + list.length, 0);
  const undatedSkipped = invalidRange ? 0 : countUndatedMistakes(topicRows, range, selectedSources);
  const allGroupsCount = groupAttempts(rows, ['', ''], []).length;
  const selected = groups.filter(([key]) => checked.has(key));
  const exportTargets = selected.length ? selected : groups;
  const hasActiveFilters = Boolean(timeWindow !== 'all' || selectedSources.length || selectedTopics.length || repeatOnly);
  const feedPendingBatches: PendingBatchInfo[] = (feed.data ?? [])
    .filter((b) => (!cls || b.classId === cls.id) && (b.counts?.needsReview ?? 0) > 0)
    .map((b) => ({ id: b.id, title: b.title, needsReview: b.counts.needsReview }));
  const pendingBatches: PendingBatchInfo[] = diagnostics?.needsReviewBatches?.length
    ? diagnostics.needsReviewBatches
    : feedPendingBatches.length
      ? feedPendingBatches
      : diagnostics?.firstPendingBatchId && (diagnostics.pendingReviewSubmissions ?? 0) > 0
        ? [{ id: diagnostics.firstPendingBatchId, title: '待复核测评', needsReview: diagnostics.pendingReviewSubmissions ?? 1 }]
        : [];
  const totalPendingReview =
    diagnostics?.pendingReviewSubmissions ??
    diagnostics?.pendingReviewCount ??
    pendingBatches.reduce((sum, b) => sum + b.needsReview, 0);
  const unboundSubmissions = diagnostics?.unboundSubmissions ?? 0;
  const firstActionBatchId = pendingBatches[0]?.id || diagnostics?.firstPendingBatchId || '';
  const name = student?.displayName || student?.username || '学生历史错题本';
  const title = name + ' · 错题二刷练习卷';
  const error = classes.error ?? students.error ?? history.error ?? feed.error ?? papers.error;
  const scope = {
    className: cls?.name ?? '',
    period: periodLabel,
    range,
    source: formatSourceFilterLabel(selectedSources),
    topic: selectedTopics.join('、'),
    includeUndated: includeUndatedActive,
  };
  const printing = preview && exportTargets.length > 0;

  useLayoutEffect(() => {
    if (!printing) return;
    document.body.classList.add('hb-printing-worksheet');
    return () => document.body.classList.remove('hb-printing-worksheet');
  }, [printing]);

  const resetFilters = () => {
    setTimeWindow('all'); setFrom(''); setTo('');
    setSelectedSources([]); setSelectedTopics([]); setRepeatOnly(false); setIncludeUndated(false);
  };

  if (printing) {
    const items = exportTargets.map(([, [q]]) => ({
      ...q, key: q.questionResultId, title: q.title || '第 ' + q.questionNo + ' 题',
      answerLatex: q.answerLatex || answers.get(q.paperQuestionId ?? '') || answers.get(q.questionId ?? ''),
      studentWrongLatex: undefined,
    }));
    const sheet = { heading: title, subtitle: '共 ' + items.length + ' 题 · 日期：____________', items, includeAnswers };
    return (
      <div className="hb-stack">
        <div className="hb-between">
          <Button size="sm" variant="secondary" onClick={() => setPreview(false)}>返回选题</Button>
          <div className="hb-row">
            <label className="inline-flex items-center gap-2 text-[13px]">
              <Checkbox checked={includeAnswers} onCheckedChange={(v) => setIncludeAnswers(v === true)} />
              附参考答案与解析页
            </label>
            <Button size="sm" variant="primary" onClick={() => window.print()}>打印 / 另存为 A4 PDF</Button>
          </div>
        </div>
        <WorksheetPrintBody {...sheet} />
        {createPortal(<div className="print-only-worksheet"><WorksheetPrintBody {...sheet} isPrintPortal /></div>, document.body)}
      </div>
    );
  }

  return (
    <div className="hb-history-layout grid grid-cols-1 items-start gap-4 lg:grid-cols-[240px_minmax(0,1fr)] lg:gap-5">
      <HistoryRoster
        classes={classes.data ?? []}
        currentClass={cls}
        explicitClassId={Boolean(room)}
        onSelectClass={(classId) => patchSearchParams(setParams, { classId, studentId: null })}
        students={students.data ?? []}
        currentStudentId={student?.id}
        activeMistakeCount={history.isSuccess ? allGroupsCount : undefined}
        pendingBatches={pendingBatches}
        onSelectStudent={(studentId) => patchSearchParams(setParams, { studentId })}
        scope={scope}
        exportDisabled={invalidRange || !students.data?.length}
      />
      <section className="hb-stack min-w-0">
        <PageHeader
          title={name}
          meta={history.isLoading ? '正在读取错题…' : `共 ${groups.length} 道错题 · 累计 ${totalAttempts} 次失分`}
          actions={groups.length > 0 && !invalidRange ? (
            <>
              <Button size="sm" variant="primary" onClick={() => setPreview(true)}>
                A4 二刷卷预览 / 打印（{exportTargets.length} 题）
              </Button>
              <HistoryExportMenu
                name={name}
                selected={exportTargets.map(([, [q]]) => q)}
                disabled={invalidRange || !students.data?.length}
                scope={scope}
              />
            </>
          ) : undefined}
        />
        <HistoryFilterBar
          timeWindow={timeWindow}
          onTimeWindowChange={(next) => { setTimeWindow(next); if (next === 'all') setIncludeUndated(false); }}
          from={from} to={to} onFromChange={setFrom} onToChange={setTo}
          selectedSources={selectedSources} onSourcesChange={setSelectedSources}
          topicOptions={topics} selectedTopics={selectedTopics} onTopicsChange={setSelectedTopics}
          repeatOnly={repeatOnly} onRepeatOnlyChange={setRepeatOnly}
          hasActiveFilters={hasActiveFilters} onResetFilters={resetFilters}
        />
        {error && <div role="alert" className="hb-risk text-[13px]">{error.message}</div>}
        {undatedSkipped > 0 && (
          <p role="status" className="rounded-[4px] border border-[var(--border-default)] bg-[var(--bg-subtle)] px-3 py-2 text-[12px] text-[var(--ink-secondary)]">
            {includeUndatedActive ? (
              <>已纳入 {undatedSkipped} 道未标日期错题，<button type="button" className="hb-link px-1" onClick={() => setIncludeUndated(false)}>仅看已标日期</button></>
            ) : (
              <>另有 {undatedSkipped} 道未标日期错题未计入当前时间窗：
                <button type="button" className="hb-link px-1" onClick={() => setIncludeUndated(true)}>含未标日期错题</button>
                <button type="button" className="hb-link px-1" onClick={() => { setTimeWindow('all'); setIncludeUndated(false); }}>切回全部时间</button></>
            )}
          </p>
        )}
        {groups.length > 0 && (
          <div className="flex items-center justify-between gap-2 text-[12px] text-[var(--ink-muted)]">
            <span>{selected.length ? `已勾选 ${selected.length} / ${groups.length} 题（导出仅含勾选）` : '未勾选时默认导出当前筛选全部题目'}</span>
            <button type="button" className="hb-link" onClick={() => setChecked(new Set(selected.length === groups.length ? [] : groups.map(([key]) => key)))}>
              {selected.length && selected.length === groups.length ? '取消全选' : '全选当前范围'}
            </button>
          </div>
        )}
        {!groups.length && !history.isLoading && (
          invalidRange ? (
            <EmptyState title="请填写完整的自定义日期范围" description="开始日期必须早于结束日期。" />
          ) : rows.length > 0 ? (
            <EmptyState
              title="当前筛选条件下无错题"
              description={`该生共有 ${allGroupsCount} 道历史错题，可重置筛选查看全部。`}
              action={<Button size="sm" variant="secondary" onClick={resetFilters}>重置筛选</Button>}
            />
          ) : totalPendingReview > 0 && pendingBatches.length > 0 ? (
            <EmptyState
              icon={<AlertCircle className="h-6 w-6 text-[var(--verdict-review)]" />}
              title={`本班有 ${totalPendingReview} 份待复核测评尚未定案`}
              description="确认复核后错题将自动归入学生历史错题本。"
              action={
                <Link
                  to={`/batches/${encodeURIComponent(pendingBatches[0].id)}/review`}
                  className="inline-flex h-9 items-center gap-1.5 rounded-[4px] bg-[var(--action-primary)] px-3.5 text-[13px] font-medium text-white hover:bg-[var(--action-primary-hover)]"
                >
                  前往复核 <ArrowRight className="h-3.5 w-3.5" aria-hidden="true" />
                </Link>
              }
            />
          ) : unboundSubmissions > 0 && firstActionBatchId ? (
            <EmptyState
              icon={<AlertCircle className="h-6 w-6 text-[var(--verdict-review)]" />}
              title={`本班有 ${unboundSubmissions} 份答卷尚未归属学生`}
              description="归属学生姓名后，错题将自动归档至对应学生错题本。"
              action={
                <Link
                  to={`/batches/${encodeURIComponent(firstActionBatchId)}`}
                  className="inline-flex h-9 items-center gap-1.5 rounded-[4px] bg-[var(--action-primary)] px-3.5 text-[13px] font-medium text-white hover:bg-[var(--action-primary-hover)]"
                >
                  前往归属答卷 <ArrowRight className="h-3.5 w-3.5" aria-hidden="true" />
                </Link>
              }
            />
          ) : (
            <EmptyState icon={<FileCheck2 className="h-6 w-6" />} title="暂无已归档的历史错题" description="完成作业批改并定案后，错题会自动归档至此。" />
          )
        )}
        {groups.map(([key, list], index) => (
          <HistoryCard
            key={key}
            index={index}
            attempts={list}
            topics={topicsOfRow(list[0])}
            checked={checked.has(key)}
            onToggle={(nextChecked) => {
              const next = new Set(checked);
              if (nextChecked) next.add(key);
              else next.delete(key);
              setChecked(next);
            }}
          />
        ))}
      </section>
    </div>
  );
}
