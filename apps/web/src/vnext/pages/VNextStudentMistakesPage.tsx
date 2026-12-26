import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  parseStudentMistakeFeed,
  studentMistakeClient,
  type AcademicTerm,
  type MasteryState,
  type SourceFilter,
  type StudentMistakeClient,
  type StudentMistakeFeed,
} from '../api/mistakes';
import { StudentPracticeCard } from './StudentPracticeCard';
import '../styles/workspace.css';
import '../styles/vnext-pages.css';

type MasteryFilter = 'all' | MasteryState;

const sourceOptions: [SourceFilter, string][] = [
  ['all', '全部来源'],
  ['homework', '平时作业'],
  ['exit_ticket', '出门考'],
];

const masteryOptions: [MasteryFilter, string][] = [
  ['all', '全部状态'],
  ['pending', '待二刷'],
  ['practicing', '巩固中'],
  ['mastered', '已掌握'],
];

export function VNextStudentMistakesPage({
  client = studentMistakeClient,
}: {
  client?: StudentMistakeClient;
}) {
  const [selectedTermId, setSelectedTermId] = useState('');
  const [source, setSource] = useState<SourceFilter>('all');
  const [masteryFilter, setMasteryFilter] = useState<MasteryFilter>('all');
  const [terms, setTerms] = useState<AcademicTerm[]>([]);
  const [studentName, setStudentName] = useState('');
  const [feed, setFeed] = useState<StudentMistakeFeed>();
  const [pageIndex, setPageIndex] = useState(0);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [errorMessage, setErrorMessage] = useState('');
  const [notice, setNotice] = useState('');

  const loadSeqRef = useRef(0);
  const abortRef = useRef<AbortController | null>(null);
  const confirmedTermRef = useRef('');

  const load = useCallback(async (targetTermId: string, targetSource: SourceFilter) => {
    const seq = ++loadSeqRef.current;
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;

    const requestedTerm = targetTermId || confirmedTermRef.current || '';

    // Immediately clear current feed & answer visibility before awaiting new data.
    setFeed(undefined);
    setPageIndex(0);
    setLoading(true);
    setBusy(false);
    setErrorMessage('');
    setNotice('');

    try {
      const raw = await client.load(
        { termId: requestedTerm || undefined, source: targetSource },
        controller.signal,
      );
      if (seq !== loadSeqRef.current || controller.signal.aborted) return;
      const safe = parseStudentMistakeFeed(raw);

      // Validate term & source scope on ALL load paths before updating terms/feed/confirmedTermRef.
      const responseDefaultTerm = safe.terms.find(t => t.is_current)?.id || safe.terms[0]?.id || '';
      const expectedTerm = requestedTerm || responseDefaultTerm || safe.term_id || '';
      const missingScopeWithItems = !expectedTerm && safe.items.length > 0;
      const termNotInReturnedTerms =
        safe.terms.length > 0 && Boolean(expectedTerm) && !safe.terms.some(t => t.id === expectedTerm);
      const termMismatch =
        missingScopeWithItems ||
        termNotInReturnedTerms ||
        (Boolean(requestedTerm) && Boolean(safe.term_id) && safe.term_id !== requestedTerm) ||
        (Boolean(expectedTerm) && Boolean(safe.term_id) && safe.term_id !== expectedTerm) ||
        (Boolean(expectedTerm) && safe.items.some(item => item.term_id !== expectedTerm)) ||
        (!expectedTerm && new Set(safe.items.map(item => item.term_id)).size > 1);
      const sourceMismatch =
        targetSource !== 'all' && safe.items.some(item => !item.sources.includes(targetSource));
      if (termMismatch || sourceMismatch) {
        setFeed(undefined);
        setErrorMessage('返回的错题季度或来源与当前筛选不一致，请重试。');
        return;
      }

      if (safe.terms.length) setTerms(safe.terms);
      if (safe.student_name) setStudentName(safe.student_name);
      if (expectedTerm) confirmedTermRef.current = expectedTerm;
      setFeed(safe);
      setPageIndex(0);
    } catch {
      if (seq !== loadSeqRef.current || controller.signal.aborted) return;
      setFeed(undefined);
      setErrorMessage('暂时无法打开错题本。');
    } finally {
      if (seq === loadSeqRef.current && !controller.signal.aborted) {
        setLoading(false);
      }
    }
  }, [client]);

  useEffect(() => {
    void load(selectedTermId, source);
    return () => {
      loadSeqRef.current += 1;
      abortRef.current?.abort();
    };
  }, [load, selectedTermId, source]);

  const visibleItems = useMemo(() => {
    if (!feed) return [];
    if (masteryFilter === 'all') return feed.items;
    return feed.items.filter(item => item.mastery_state === masteryFilter);
  }, [feed, masteryFilter]);

  const safeIndex = visibleItems.length ? Math.min(pageIndex, visibleItems.length - 1) : 0;
  const current = visibleItems[safeIndex];
  const displayTermId =
    selectedTermId || confirmedTermRef.current || terms.find(t => t.is_current)?.id || terms[0]?.id || '';

  async function handleUpdateMastery(nextState: MasteryState) {
    if (
      !current || loading || !displayTermId ||
      current.term_id !== displayTermId ||
      (source !== 'all' && !current.sources.includes(source))
    ) return;
    const seq = loadSeqRef.current;
    const targetId = current.mistake_id;
    setBusy(true);
    setNotice('');
    try {
      const updated = await client.updateMastery(targetId, nextState);
      if (seq !== loadSeqRef.current) return;
      setFeed(prev => prev && {
        ...prev,
        items: prev.items.map(item =>
          item.mistake_id === updated.mistake_id
            ? { ...item, mastery_state: updated.mastery_state }
            : item,
        ),
      });
      setNotice('练习状态已更新');
    } catch {
      if (seq !== loadSeqRef.current) return;
      setNotice('保存状态失败，请重试。');
    } finally {
      if (seq === loadSeqRef.current) setBusy(false);
    }
  }

  return (
    <main className="vn-student-shell">
      <div className="vn-student-column">
        <header className="vn-qcard-head">
          <strong>我的季度错题二刷本</strong>
          {studentName && <span>{studentName}</span>}
        </header>

        {notice && <p className="vn-notice" role="status">{notice}</p>}
        {errorMessage && (
          <div role="alert" className="vn-alert">
            {errorMessage}
            <button type="button" className="vn-btn" onClick={() => void load(selectedTermId, source)}>
              重试
            </button>
          </div>
        )}

        <div className="vn-filter-row" role="region" aria-label="错题筛选">
          {terms.length > 0 && (
            <select
              className="vn-select"
              aria-label="选择季度"
              value={displayTermId}
              onChange={e => setSelectedTermId(e.target.value)}
            >
              {terms.map(t => (
                <option key={t.id} value={t.id}>{t.name}</option>
              ))}
            </select>
          )}
          <select
            className="vn-select"
            aria-label="选择来源"
            value={source}
            onChange={e => setSource(e.target.value as SourceFilter)}
          >
            {sourceOptions.map(([key, label]) => (
              <option key={key} value={key}>{label}</option>
            ))}
          </select>
          <select
            className="vn-select"
            aria-label="选择掌握状态"
            value={masteryFilter}
            onChange={e => {
              setMasteryFilter(e.target.value as MasteryFilter);
              setPageIndex(0);
            }}
          >
            {masteryOptions.map(([key, label]) => (
              <option key={key} value={key}>{label}</option>
            ))}
          </select>
        </div>

        {loading && !errorMessage && <p className="vn-empty" role="status">正在加载错题本…</p>}

        {!loading && !errorMessage && feed && (
          current ? (
            <>
              <StudentPracticeCard
                key={`${current.mistake_id}:${current.term_id}:${feed.show_answers ? '1' : '0'}`}
                item={current}
                showAnswers={feed.show_answers}
                index={safeIndex}
                total={visibleItems.length}
                busy={busy}
                onUpdateMastery={next => void handleUpdateMastery(next)}
              />
              <nav className="vn-student-nav" aria-label="切换题目">
                <button
                  type="button"
                  className="vn-btn"
                  disabled={safeIndex === 0}
                  onClick={() => setPageIndex(i => Math.max(0, i - 1))}
                >
                  上一题
                </button>
                <span>{safeIndex + 1} / {visibleItems.length}</span>
                <button
                  type="button"
                  className="vn-btn"
                  disabled={safeIndex >= visibleItems.length - 1}
                  onClick={() => setPageIndex(i => Math.min(visibleItems.length - 1, i + 1))}
                >
                  下一题
                </button>
              </nav>
            </>
          ) : (
            <p className="vn-empty">当前筛选条件下暂无需要二刷的错题。</p>
          )
        )}
      </div>
    </main>
  );
}

export function Component() {
  return <VNextStudentMistakesPage />;
}
