import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  studentMistakeClient,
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
  const [termId, setTermId] = useState('');
  const [source, setSource] = useState<SourceFilter>('all');
  const [masteryFilter, setMasteryFilter] = useState<MasteryFilter>('all');
  const [feed, setFeed] = useState<StudentMistakeFeed>();
  const [pageIndex, setPageIndex] = useState(0);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const [notice, setNotice] = useState('');

  const load = useCallback(async (signal?: AbortSignal) => {
    setFailed(false);
    try {
      const next = await client.load({ termId: termId || undefined, source }, signal);
      setFeed(next);
      setPageIndex(0);
      if (!termId && next.terms.length) {
        const active = next.terms.find(t => t.is_current) ?? next.terms[0];
        setTermId(active.id);
      }
    } catch {
      if (!signal?.aborted) setFailed(true);
    }
  }, [client, termId, source]);

  useEffect(() => {
    const controller = new AbortController();
    void load(controller.signal);
    return () => controller.abort();
  }, [load]);

  const visibleItems = useMemo(() => {
    if (!feed) return [];
    if (masteryFilter === 'all') return feed.items;
    return feed.items.filter(item => item.mastery_state === masteryFilter);
  }, [feed, masteryFilter]);

  const safeIndex = visibleItems.length ? Math.min(pageIndex, visibleItems.length - 1) : 0;
  const current = visibleItems[safeIndex];

  async function handleUpdateMastery(nextState: MasteryState) {
    if (!current) return;
    setBusy(true);
    setNotice('');
    try {
      const updated = await client.updateMastery(current.mistake_id, nextState);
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
      setNotice('保存状态失败，请重试。');
    } finally {
      setBusy(false);
    }
  }

  return (
    <main className="vn-student-shell">
      <div className="vn-student-column">
        <header className="vn-qcard-head">
          <strong>我的季度错题二刷本</strong>
          {feed?.student_name && <span>{feed.student_name}</span>}
        </header>

        {notice && <p className="vn-notice" role="status">{notice}</p>}
        {failed && (
          <div role="alert" className="vn-alert">
            暂时无法打开错题本。
            <button type="button" className="vn-btn" onClick={() => void load()}>重试</button>
          </div>
        )}
        {!failed && !feed && <p className="vn-empty" role="status">正在加载错题本…</p>}

        {feed && (
          <>
            <div className="vn-filter-row" role="region" aria-label="错题筛选">
              <select
                className="vn-select"
                aria-label="选择季度"
                value={termId || feed.terms[0]?.id || ''}
                onChange={e => setTermId(e.target.value)}
              >
                {feed.terms.map(t => (
                  <option key={t.id} value={t.id}>{t.name}</option>
                ))}
              </select>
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

            {current ? (
              <>
                <StudentPracticeCard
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
            )}
          </>
        )}
      </div>
    </main>
  );
}

export function Component() {
  return <VNextStudentMistakesPage />;
}
