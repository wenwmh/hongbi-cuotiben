import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { ArrowLeft } from 'lucide-react';
import { MathText } from '@/components/MathText';
import { collectDescendantIds } from '../api/figureEligibility';
import type { OptionLayout } from '../api/library';
import {
  libraryClient,
  type LibraryClient,
  type LibraryQuestion,
  type LibrarySnapshot,
} from '../api/libraryBank';
import { QuestionFigureRenderer } from '../components/QuestionFigureRenderer';
import type { RenderPanel } from '../components/figureSource';
import { LibraryQuestionDrawer } from './LibraryQuestionDrawer';
import { LibraryTaxonomyTree, type TagScope } from './LibraryTaxonomyTree';
import '../styles/workspace.css';
import '../styles/vnext-pages.css';

const layouts: [OptionLayout, string][] = [
  ['auto', '自动排版'],
  ['inline-4', '四列选项'],
  ['grid-2', '两列选项'],
  ['list', '单列选项'],
];

export function VNextLibraryWorkspace({ client = libraryClient }: { client?: LibraryClient }) {
  const [data, setData] = useState<LibrarySnapshot>();
  const [failed, setFailed] = useState(false);
  const [selectedNodeId, setSelectedNodeId] = useState<string | null>(null);
  const [tagScope, setTagScope] = useState<TagScope>('all');
  const [search, setSearch] = useState('');
  const [layoutOverride, setLayoutOverride] = useState<OptionLayout>('auto');
  const [activeId, setActiveId] = useState<string | null>(null);
  const [lockedQuestions, setLockedQuestions] = useState<Set<string>>(new Set());

  const loadSeqRef = useRef(0);
  const loadAbortRef = useRef<AbortController | null>(null);
  const versionMapRef = useRef<Map<string, number>>(new Map());
  const lockedRef = useRef<Set<string>>(new Set());

  const acquireLock = useCallback((questionId: string): boolean => {
    if (lockedRef.current.has(questionId)) return false;
    lockedRef.current.add(questionId);
    setLockedQuestions(new Set(lockedRef.current));
    return true;
  }, []);

  const releaseLock = useCallback((questionId: string) => {
    if (!lockedRef.current.delete(questionId)) return;
    setLockedQuestions(new Set(lockedRef.current));
  }, []);

  const load = useCallback(async (propagateError = false) => {
    const seq = ++loadSeqRef.current;
    loadAbortRef.current?.abort();
    const controller = new AbortController();
    loadAbortRef.current = controller;
    setFailed(false);
    try {
      const next = await client.load(controller.signal);
      if (seq !== loadSeqRef.current || controller.signal.aborted) {
        if (propagateError) throw new Error('reload_superseded');
        return;
      }
      versionMapRef.current = new Map(next.questions.map(q => [q.id, q.version]));
      setData(next);
    } catch (err) {
      if (seq !== loadSeqRef.current || controller.signal.aborted) {
        if (propagateError) throw new Error('reload_superseded');
        return;
      }
      if (!propagateError) {
        setFailed(true);
        return;
      }
      throw err;
    }
  }, [client]);

  const reloadOrThrow = useCallback(() => load(true), [load]);

  useEffect(() => {
    void load(false);
    return () => {
      loadSeqRef.current += 1;
      loadAbortRef.current?.abort();
    };
  }, [load]);

  const filtered = useMemo(() => {
    if (!data) return [];
    const term = search.trim().toLowerCase();
    const descendantIds = selectedNodeId
      ? collectDescendantIds(data.taxonomy, selectedNodeId)
      : null;

    return data.questions.filter(q => {
      const scopeMatch = (t: { node_id: string; is_primary: boolean }) => {
        if (descendantIds && !descendantIds.has(t.node_id)) return false;
        if (tagScope === 'primary') return t.is_primary;
        if (tagScope === 'secondary') return !t.is_primary;
        return true;
      };
      if (descendantIds || tagScope !== 'all') {
        if (!q.tags.some(scopeMatch)) return false;
      }
      if (!term) return true;
      const inStem = q.stem.toLowerCase().includes(term);
      const inTag = q.tags.some(t => t.name.toLowerCase().includes(term));
      return inStem || inTag;
    });
  }, [data, selectedNodeId, tagScope, search]);

  const activeQuestion = data?.questions.find(q => q.id === activeId) ?? null;
  const firstPendingId = useMemo(
    () => data?.questions.find(q => q.figure_cards.length > 0)?.id ?? null,
    [data],
  );

  const handleUpdated = useCallback((next: LibraryQuestion): boolean => {
    const currentVersion = versionMapRef.current.get(next.id);
    if (currentVersion === undefined || next.version < currentVersion) return false;
    versionMapRef.current.set(next.id, next.version);
    loadSeqRef.current += 1;
    loadAbortRef.current?.abort();
    setData(prev => {
      if (!prev) return prev;
      return {
        ...prev,
        questions: prev.questions.map(q =>
          q.id === next.id && next.version >= q.version ? next : q,
        ),
      };
    });
    return true;
  }, []);

  return (
    <main className="vn-workspace">
      <header className="vn-toolbar">
        <div>
          <Link to="/assessments" aria-label="返回阅卷列表"><ArrowLeft size={18} /></Link>
          <strong>题库与考点审校</strong>
        </div>
        <span />
        <button
          type="button"
          className="vn-primary vn-btn"
          disabled={!firstPendingId}
          onClick={() => firstPendingId && setActiveId(firstPendingId)}
        >
          审校待确认配图
        </button>
      </header>

      <div className="vn-page-body">
        {failed && (
          <div role="alert" className="vn-alert">
            暂时无法打开题库。
            <button type="button" className="vn-btn" onClick={() => void load(false)}>重试</button>
          </div>
        )}
        {!failed && !data && <p className="vn-empty" role="status">正在加载题库…</p>}

        {data && (
          <>
            <div className="vn-filter-row">
              <input
                type="search"
                className="vn-input"
                aria-label="搜索题干或考点"
                placeholder="搜索题干关键词或考点名称…"
                value={search}
                onChange={e => setSearch(e.target.value)}
              />
              <select
                className="vn-select"
                aria-label="选项列数排版"
                value={layoutOverride}
                onChange={e => setLayoutOverride(e.target.value as OptionLayout)}
              >
                {layouts.map(([value, label]) => (
                  <option key={value} value={value}>{label}</option>
                ))}
              </select>
            </div>

            <div className="vn-library-grid">
              <LibraryTaxonomyTree
                nodes={data.taxonomy}
                selectedNodeId={selectedNodeId}
                tagScope={tagScope}
                totalCount={data.questions.length}
                onSelectNode={setSelectedNodeId}
                onChangeScope={setTagScope}
              />

              <section className="vn-card-list" aria-label="题目列表">
                {filtered.length === 0 && <p className="vn-empty">当前筛选条件下暂无题目。</p>}
                {filtered.map(q => (
                  <article key={q.id} className="vn-qcard">
                    <header className="vn-qcard-head">
                      <div className="vn-tags">
                        {q.tags.map(tag => (
                          <span
                            key={tag.node_id}
                            className={tag.is_primary ? 'vn-tag vn-tag-primary' : 'vn-tag'}
                          >
                            {tag.is_primary ? `主考点：${tag.name}` : tag.name}
                          </span>
                        ))}
                        {q.figure_cards.length > 0 && (
                          <span className="vn-tag vn-badge-practicing">待审配图 {q.figure_cards.length}</span>
                        )}
                      </div>
                      <button type="button" className="vn-btn" onClick={() => setActiveId(q.id)}>
                        编辑标签与配图
                      </button>
                    </header>
                    <div><MathText text={q.stem} /></div>
                    <QuestionFigureRenderer
                      figures={q.figures as RenderPanel[]}
                      options={q.options}
                      parts={q.parts}
                      option_layout={layoutOverride === 'auto' ? q.option_layout : layoutOverride}
                      option_media_mode={q.option_media_mode}
                    />
                  </article>
                ))}
              </section>
            </div>
          </>
        )}
      </div>

      {activeQuestion && data && (
        <LibraryQuestionDrawer
          key={`${activeQuestion.id}-${activeQuestion.version}`}
          question={activeQuestion}
          taxonomy={data.taxonomy}
          client={client}
          locked={lockedQuestions.has(activeQuestion.id)}
          acquireLock={acquireLock}
          releaseLock={releaseLock}
          onUpdated={handleUpdated}
          onReload={reloadOrThrow}
          onClose={() => setActiveId(null)}
        />
      )}
    </main>
  );
}

export function Component() {
  return <VNextLibraryWorkspace />;
}
