import { useCallback, useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { ArrowLeft } from 'lucide-react';
import {
  classMistakeClient,
  type ClassMistakeClient,
  type ClassMistakeHubData,
  type SourceFilter,
  type StudentTermLedger,
} from '../api/mistakes';
import { ClassMistakeList } from './ClassMistakeList';
import { StudentMistakeDrilldown } from './StudentMistakeDrilldown';
import '../styles/workspace.css';
import '../styles/vnext-pages.css';

type HubView = 'class' | 'student';

const sourceOptions: [SourceFilter, string][] = [
  ['all', '全部来源'],
  ['homework', '平时作业'],
  ['exit_ticket', '出门考'],
];

export function VNextClassMistakeHub({ client = classMistakeClient }: { client?: ClassMistakeClient }) {
  const [view, setView] = useState<HubView>('class');
  const [termId, setTermId] = useState<string>('');
  const [source, setSource] = useState<SourceFilter>('all');
  const [data, setData] = useState<ClassMistakeHubData>();
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [studentId, setStudentId] = useState<string | null>(null);
  const [ledger, setLedger] = useState<StudentTermLedger>();
  const [loadingLedger, setLoadingLedger] = useState(false);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const [notice, setNotice] = useState('');

  const loadHub = useCallback(async (signal?: AbortSignal) => {
    setFailed(false);
    try {
      const next = await client.loadHub({ termId: termId || undefined, source }, signal);
      setData(next);
      setSelectedIds(new Set());
      if (!termId && next.terms.length) {
        const active = next.terms.find(t => t.is_current) ?? next.terms[0];
        setTermId(active.id);
      }
      setStudentId(prev => (prev && next.students.some(s => s.student_id === prev)
        ? prev
        : next.students[0]?.student_id ?? null));
    } catch {
      if (!signal?.aborted) setFailed(true);
    }
  }, [client, termId, source]);

  useEffect(() => {
    const controller = new AbortController();
    void loadHub(controller.signal);
    return () => controller.abort();
  }, [loadHub]);

  const effectiveTermId = termId || data?.terms.find(t => t.is_current)?.id || data?.terms[0]?.id || '';

  useEffect(() => {
    if (view !== 'student' || !studentId || !effectiveTermId) return;
    const controller = new AbortController();
    setLoadingLedger(true);
    client.loadStudentLedger(studentId, { termId: effectiveTermId, source }, controller.signal)
      .then(next => {
        if (!controller.signal.aborted) setLedger(next);
      })
      .catch(() => {
        if (!controller.signal.aborted) setNotice('读取学生错题档案失败，请重试。');
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoadingLedger(false);
      });
    return () => controller.abort();
  }, [client, view, studentId, effectiveTermId, source]);

  function toggleQuestion(questionId: string) {
    setSelectedIds(prev => {
      const next = new Set(prev);
      if (next.has(questionId)) next.delete(questionId);
      else next.add(questionId);
      return next;
    });
  }

  async function handleAssemble() {
    if (!selectedIds.size || !effectiveTermId) return;
    setBusy(true);
    setNotice('');
    try {
      const res = await client.assembleReviewPaper({
        term_id: effectiveTermId,
        source,
        question_ids: Array.from(selectedIds),
      });
      setNotice(`已生成讲评卷「${res.title}」（共 ${res.count} 题）`);
      setSelectedIds(new Set());
    } catch {
      setNotice('生成讲评卷失败，请重试。');
    } finally {
      setBusy(false);
    }
  }

  async function handlePersonalDrill() {
    if (!studentId || !ledger || !ledger.mistakes.length || !effectiveTermId) return;
    setBusy(true);
    setNotice('');
    try {
      const res = await client.generatePersonalDrill({
        student_id: studentId,
        term_id: effectiveTermId,
        source,
        mistake_ids: ledger.mistakes.map(m => m.mistake_id),
      });
      setNotice(`已为 ${ledger.student_name} 生成个人二刷卷「${res.title}」（共 ${res.count} 题）`);
    } catch {
      setNotice('生成个人二刷卷失败，请重试。');
    } finally {
      setBusy(false);
    }
  }

  return (
    <main className="vn-workspace">
      <header className="vn-toolbar">
        <div>
          <Link to="/batches" aria-label="返回阅卷列表"><ArrowLeft size={18} /></Link>
          <strong>{data?.class_name ? `${data.class_name} · 错题中心` : '班级错题中心'}</strong>
        </div>
        <nav aria-label="错题视图">
          {view === 'class' ? (
            <span aria-current="page">班级高频共性错题</span>
          ) : (
            <button type="button" onClick={() => setView('class')}>班级高频共性错题</button>
          )}
          {view === 'student' ? (
            <span aria-current="page">按学生穿透</span>
          ) : (
            <button type="button" onClick={() => setView('student')}>按学生穿透</button>
          )}
        </nav>
        {view === 'class' ? (
          <button
            type="button"
            className="vn-primary vn-btn"
            disabled={busy || selectedIds.size === 0}
            onClick={() => void handleAssemble()}
          >
            一键组讲评卷{selectedIds.size > 0 ? ` (${selectedIds.size})` : ''}
          </button>
        ) : (
          <button
            type="button"
            className="vn-primary vn-btn"
            disabled={busy || !ledger || ledger.mistakes.length === 0}
            onClick={() => void handlePersonalDrill()}
          >
            生成个人二刷卷
          </button>
        )}
      </header>

      <div className="vn-page-body">
        {notice && <p className="vn-notice" role="status">{notice}</p>}
        {failed && (
          <div role="alert" className="vn-alert">
            暂时无法加载班级错题。
            <button type="button" className="vn-btn" onClick={() => void loadHub()}>重试</button>
          </div>
        )}
        {!failed && !data && <p className="vn-empty" role="status">正在加载班级错题…</p>}

        {data && (
          <>
            <div className="vn-filter-row" role="region" aria-label="季度与来源筛选">
              <select
                className="vn-select"
                aria-label="选择季度或学期"
                value={effectiveTermId}
                onChange={e => setTermId(e.target.value)}
              >
                {data.terms.map(t => (
                  <option key={t.id} value={t.id}>{t.name}</option>
                ))}
              </select>
              <div className="vn-filter-row" role="group" aria-label="错题来源">
                {sourceOptions.map(([key, label]) => (
                  <button
                    key={key}
                    type="button"
                    className="vn-btn"
                    aria-pressed={source === key}
                    onClick={() => setSource(key)}
                  >
                    {label}
                  </button>
                ))}
              </div>
            </div>

            {view === 'class' ? (
              <ClassMistakeList
                items={data.class_mistakes}
                selectedIds={selectedIds}
                onToggle={toggleQuestion}
              />
            ) : (
              <StudentMistakeDrilldown
                students={data.students}
                selectedStudentId={studentId}
                ledger={ledger}
                loading={loadingLedger}
                onSelectStudent={setStudentId}
              />
            )}
          </>
        )}
      </div>
    </main>
  );
}

export function Component() {
  return <VNextClassMistakeHub />;
}
