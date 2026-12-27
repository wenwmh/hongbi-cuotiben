import { useEffect, useMemo, useRef, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  PencilRuler,
  Camera,
  Upload,
  ShoppingBasket,
  Trash2,
  PenLine,
  Search,
  Layers,
  ScanLine,
  RotateCcw,
} from 'lucide-react';
import type { Paper, PoolQuestionView, PoolStatus } from '@hongbi/schema';
import { api } from '@/lib/api';
import { useToast } from '@/app/providers';
import { getPoolStatusMeta } from '@/lib/format';
import { Checkbox, Switch } from '@/components/ui/controls';
import { ModalDialog, Select } from '@/components/ui/primitives';
import { ConfirmDialog } from '@/components/ui/alert-dialog';
import { AssemblePaperModal } from '@/components/AssemblePaperModal';
import { RedrawFigureModal } from '@/components/RedrawFigureModal';
import { PoolPhotoCaptureDialog } from '../papers/QuestionPoolWorkbench';
import { usePoolPhotos } from '../papers/PoolPhotoSession';
import { useQuestionManagement } from '../papers/useQuestionManagement';
import { useBackgroundRedraw } from '../papers/useBackgroundRedraw';
import { patchPoolLists, refreshSharedQuestion } from '../papers/libraryCache';
import { QuestionActions, QuestionReferencePill, QuestionReferences } from '../papers/QuestionActions';
import { QuestionDeleteDialog } from '../papers/QuestionDeleteDialog';
import { PaperBuilder } from '../paper-builder/PaperBuilder';
import { alternatives, groupQuestions, total } from '../paper-builder/structure';
import { percentage, sourceOf } from '../mistakes/assessment';
import { Question, EditQuestion } from './Question';
import {
  category,
  difficulty,
  pageSize,
  needsVector,
  requiresReview,
  usePaperSources,
  useClassRates,
  loadCatalog,
} from './catalog';
import './workspace.css';
import './bank.css';

type Basket = Map<string, PoolQuestionView>;
type Props = {
  papers: Paper[];
  initialQuery: string;
  selectedMap: Basket;
  setSelectedMap: React.Dispatch<React.SetStateAction<Basket>>;
  upload: () => void;
};

const statuses = { all: '全部状态', verified: '已入库', candidate: '待确认', incomplete: '待补全' };
const defaults = {
  type: '全部',
  level: '全部',
  attribute: '全部',
  status: 'all' as PoolStatus | 'all',
  hide: false,
  topic: '',
  paper: '',
  pending: false,
};

function Facets({
  label,
  options,
  value,
  change,
}: {
  label: string;
  options: string[];
  value: string;
  change: (v: string) => void;
}) {
  return (
    <div className="hb-facets" role="group" aria-label={label}>
      <span>{label}</span>
      {options.map((item) => (
        <button key={item} aria-pressed={value === item} onClick={() => change(item)}>
          {item}
        </button>
      ))}
    </div>
  );
}

export function Bank({ papers, initialQuery, selectedMap, setSelectedMap, upload }: Props) {
  const client = useQueryClient();
  const navigate = useNavigate();
  const { push } = useToast();
  const [query, setQuery] = useState(initialQuery);
  const [term, setTerm] = useState(initialQuery);
  const [filters, setFilters] = useState(defaults);
  const [byPaper, setByPaper] = useState(false);
  const [offset, setOffset] = useState(0);
  const [room, setRoom] = useState('');
  const [similar, setSimilar] = useState<PoolQuestionView>();
  const [solution, setSolution] = useState('');
  const [reference, setReference] = useState('');
  const [editing, setEditing] = useState<PoolQuestionView | 'new'>();
  const [photo, setPhoto] = useState(false);
  const [quick, setQuick] = useState(false);
  const [building, setBuilding] = useState<PoolQuestionView[]>();
  const [review, setReview] = useState<PoolQuestionView>();
  const [redraw, setRedraw] = useState<PoolQuestionView>();
  const redrawTrigger = useRef<HTMLButtonElement>(null);
  const search = useRef<HTMLInputElement>(null);
  const root = useRef<HTMLDivElement>(null);
  const redraws = useBackgroundRedraw<PoolQuestionView>('pool');
  const photos = usePoolPhotos();
  const remaining = photos.items.filter((i) => i.status !== 'saved').length;
  const classes = useQuery({ queryKey: ['classes'], queryFn: api.listClasses });
  const classroom = classes.data?.find((c) => c.id === room) ?? classes.data?.[0];
  const feed = useQuery({
    queryKey: ['batches', 'report'],
    queryFn: api.listBatchSummaries,
    enabled: !!classroom,
  });
  const sources = usePaperSources(papers.filter((p) => p.status === 'done').map((p) => p.id));
  const batches = (feed.data ?? []).filter((b) => b.classId === classroom?.id && b.paperId && b.counts.done);
  const rates = useClassRates(batches, sources.data?.byId);
  const params = {
    poolStatus: filters.status,
    ...(term ? { q: term, mode: 'hybrid' as const } : {}),
    offset,
    limit: pageSize,
  };
  const page = useQuery({
    queryKey: ['pool-questions', params],
    queryFn: () => api.listPoolQuestions(params),
  });
  const all = useQuery({
    queryKey: ['pool-questions', { poolStatus: 'all' }, 'catalog'],
    queryFn: ({ signal }) => loadCatalog({ poolStatus: 'all' }, signal),
    enabled: Boolean(page.data && (page.data.total > pageSize || filters.status !== 'all' || term)),
    staleTime: 60000,
  });
  const catalog = all.data?.items ?? page.data?.items ?? [];
  const tags = new Map<string, number>();
  for (const q of catalog) {
    for (const tag of new Set(q.knowledgePoints)) tags.set(tag, (tags.get(tag) ?? 0) + 1);
  }
  const custom = Boolean(
    similar ||
      filters.pending ||
      filters.topic ||
      filters.paper ||
      filters.hide ||
      filters.type !== '全部' ||
      filters.level !== '全部' ||
      filters.attribute !== '全部',
  );
  const ranked = useQuery({
    queryKey: ['pool-questions', { q: term, poolStatus: filters.status }, 'ranked'],
    queryFn: ({ signal }) => loadCatalog({ ...params, offset: 0 }, signal),
    enabled: custom && Boolean(term),
  });
  const base = term ? (ranked.data?.items ?? []) : catalog;
  const matches = similar ? alternatives(similar, base, new Set([similar.id])) : base;
  const filtered = !custom
    ? []
    : matches.filter((q) => {
        const refs = sources.data?.byQuestion.get(q.id) ?? [];
        const rate = rates.data?.get(q.id);
        if (filters.status !== 'all' && q.poolStatus !== filters.status) return false;
        if (filters.type !== '全部' && category(q) !== filters.type + '题') return false;
        if (filters.level !== '全部' && filters.level !== difficulty(q)) return false;
        if (filters.paper && !refs.some((p) => p.id === filters.paper)) return false;
        if (filters.topic && !q.knowledgePoints.includes(filters.topic)) return false;
        if (filters.pending && !requiresReview(q)) return false;
        if (filters.hide && rate) return false;
        if (filters.attribute === '班级高频错题') return !!rate && rate.missed / rate.count >= 0.3;
        if (filters.attribute !== '全部') {
          const source = filters.attribute === '出门考' ? '出门考' : '作业';
          return rate ? rate.sources.has(source) : refs.some((p) => sourceOf(p.title) === source);
        }
        return true;
      });
  const items = custom ? filtered.slice(offset, offset + pageSize) : (page.data?.items ?? []);
  const count = custom ? filtered.length : (page.data?.total ?? 0);
  const key = JSON.stringify([params, filters, similar?.id, classroom?.id]);
  const manage = useQuestionManagement(items, selectedMap, setSelectedMap, key);
  const selected = [...selectedMap.values()];
  const ready = selected.filter((q) => q.poolStatus !== 'incomplete');
  const sections = groupQuestions(ready);
  const score = total(sections.flatMap((s) => s.items));
  const waiting = useMemo(() => catalog.filter(requiresReview).length, [catalog]);
  const deleting = manage.plan?.action === 'delete';
  const verifying = manage.plan?.action === 'verify';
  const loading = page.isLoading || (custom && (term ? ranked.isLoading : all.isLoading));
  const error = page.error ?? (custom && (term ? ranked.error : all.error));

  useEffect(() => {
    const rows = page.data?.items ?? [];
    setSelectedMap((prev) => {
      const changed = rows.filter((q) => prev.has(q.id) && prev.get(q.id) !== q);
      if (!changed.length) return prev;
      const next = new Map(prev);
      for (const row of changed) next.set(row.id, row);
      return next;
    });
  }, [page.data, setSelectedMap]);

  useEffect(() => {
    if (!loading && page.isSuccess && offset && offset >= count)
      setOffset(Math.max(0, Math.ceil(count / pageSize) - 1) * pageSize);
  }, [offset, count, loading, page.isSuccess]);

  function resetFocus(next = 0) {
    manage.dismiss();
    setOffset(next);
    setSolution('');
    setReference('');
    root.current?.scrollIntoView?.({ block: 'start' });
  }
  function filter(values: Partial<typeof defaults>) {
    resetFocus();
    setFilters({ ...filters, ...values });
  }
  function reset() {
    resetFocus();
    setFilters(defaults);
    setTerm('');
    setQuery('');
    setSimilar(undefined);
  }
  function update(row: PoolQuestionView) {
    setSelectedMap((prev) => (prev.has(row.id) ? new Map(prev).set(row.id, row) : prev));
  }
  function applyRedraw(row: PoolQuestionView) {
    patchPoolLists(client, row.id, row);
    update(row);
    refreshSharedQuestion(client);
    push('AI 矢量重绘完成，已替换为高清矢量图', 'success');
  }

  if (building)
    return (
      <PaperBuilder
        initial={building}
        back={(rows) => {
          setBuilding(undefined);
          setSelectedMap(
            new Map(
              [...rows, ...selected.filter((q) => q.poolStatus === 'incomplete')].map((q) => [q.id, q]),
            ),
          );
          resetFocus();
        }}
      />
    );

  return (
    <div ref={root} className="hb-work hb-bank" data-slot="question-pool-workbench">
      <header className="hb-between hb-head">
        <div className="hb-row">
          <h1 aria-label="题库">题库挑题</h1>
          <Link to="?tab=papers" className="hb-link">
            试卷管理 →
          </Link>
        </div>
        <div className="hb-row">
          {!!(remaining || photos.missing) && (
            <button className="hb-link" onClick={() => setPhoto(true)}>
              {remaining ? '继续处理 ' + remaining + ' 道拍照题' : '查看拍照草稿'}
              {photos.storage === 'memory' && '（暂存失败）'}
              {!!photos.missing && '（' + photos.missing + ' 道未恢复）'}
            </button>
          )}
          <button className="hb-btn" onClick={() => setEditing('new')}>
            <PenLine size={15} />
            手动录题
          </button>
          <button aria-label="拍照录题" className="hb-btn" onClick={() => setPhoto(true)}>
            <Camera size={16} />
            单题拍照
          </button>
          <button className="hb-btn hb-primary" onClick={upload}>
            <Upload size={15} />
            录入试卷（Word / PDF / 拍照）
          </button>
        </div>
      </header>
      <div className="hb-bank-grid">
        <nav aria-label="题库目录" className="hb-panel hb-tree">
          <div className="hb-facets">
            {['按考点', '按历史试卷'].map((label, i) => (
              <button
                key={label}
                aria-pressed={byPaper === !!i}
                onClick={() => {
                  setByPaper(!!i);
                  filter({ topic: '', paper: '' });
                }}
              >
                {label}
              </button>
            ))}
          </div>
          <button
            className="hb-option"
            aria-pressed={!filters.topic && !filters.paper && !filters.pending}
            onClick={reset}
          >
            <Layers size={15} />
            全部题目<span>{all.data?.total ?? page.data?.total}</span>
          </button>
          <div className="hb-branches">
            {byPaper
              ? papers.map((p) => (
                  <button
                    className="hb-option"
                    key={p.id}
                    aria-pressed={filters.paper === p.id}
                    onClick={() => filter({ paper: p.id, topic: '', pending: false })}
                  >
                    {p.title}
                    <span>{sources.data?.byId.get(p.id)?.questions.length}</span>
                  </button>
                ))
              : [...tags]
                  .sort((a, b) => b[1] - a[1])
                  .map(([tag, n]) => (
                    <button
                      className="hb-option"
                      key={tag}
                      aria-pressed={filters.topic === tag}
                      onClick={() => filter({ topic: tag, paper: '', pending: false })}
                    >
                      {tag}
                      <span>{n}</span>
                    </button>
                  ))}
          </div>
          <h3>校题工作区</h3>
          <button
            className="hb-option"
            aria-pressed={filters.pending}
            onClick={() => {
              reset();
              setFilters({ ...defaults, pending: true });
            }}
          >
            <ScanLine size={16} />
            待审矢量图<span className="hb-risk">{waiting}</span>
          </button>
          <Link className="hb-link" to="?tab=search">
            题干 / 图片查重 →
          </Link>
        </nav>
        <section className="hb-stack" aria-label="题目列表">
          <div className="hb-panel hb-filter">
            <form
              className="hb-row"
              onSubmit={(e) => {
                e.preventDefault();
                resetFocus();
                setSimilar(undefined);
                setTerm(query.trim());
                if (query.trim() === term && !offset) void (custom && term ? ranked : page).refetch();
                search.current?.focus();
              }}
            >
              <input
                className="hb-field flex-1"
                ref={search}
                aria-label="搜索题库题目"
                placeholder="搜索题干、公式或考点…"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
              />
              <button className="hb-btn hb-primary" type="submit">
                <Search size={15} />
                搜索
              </button>
              <label className="hb-row hb-note">
                <Switch
                  disabled={!classroom || feed.isLoading || rates.isLoading}
                  checked={filters.hide}
                  onCheckedChange={(hide) => filter({ hide })}
                />
                隐藏已考过
              </label>
            </form>
            <Facets
              label="题型"
              options={['全部', '选择', '填空', '解答', '证明', '判断']}
              value={filters.type}
              change={(type) => filter({ type })}
            />
            <Facets
              label="难度"
              options={['全部', '基础', '中等', '压轴']}
              value={filters.level}
              change={(level) => filter({ level })}
            />
            <Facets
              label="属性"
              options={['全部', '平时作业', '出门考', '班级高频错题']}
              value={filters.attribute}
              change={(attribute) => filter({ attribute })}
            />
            <div className="hb-facets">
              <span>入库</span>
              {Object.entries(statuses).map(([status, label]) => (
                <button
                  key={status}
                  aria-pressed={filters.status === status}
                  onClick={() => filter({ status: status as typeof filters.status })}
                >
                  {label}
                </button>
              ))}
            </div>
          </div>
          <div className="hb-between hb-results">
            <QuestionActions
              manage={manage}
              items={items}
              selected={selected}
              score={selected.reduce((sum, q) => sum + q.defaultMaxScore, 0)}
              assemble={() => setQuick(true)}
            />
            <span className="hb-note">
              {similar && '同考点相似题 · '}共 {count} 题
            </span>
            <button className="hb-link" onClick={reset}>
              <RotateCcw size={14} />
              重置筛选
            </button>
          </div>
          {page.data?.searchWindow?.mode === 'hybrid' && (
            <p className="hb-note">
              语义检索最多取 {page.data.searchWindow.semanticLimit} 题参与排序，后续按关键词排序。
            </p>
          )}
          {loading ? (
            <p>正在读取题库…</p>
          ) : error ? (
            <p role="alert">
              {error.message}
              <button
                className="hb-link"
                onClick={() => void client.invalidateQueries({ queryKey: ['pool-questions'] })}
              >
                重试
              </button>
            </p>
          ) : (
            !items.length && <div className="hb-panel">没有符合条件的题目</div>
          )}
          <ul className="hb-stack" aria-label="题库列表">
            {items.map((q, i) => {
              const checked = selectedMap.has(q.id);
              const job = manage.batch.byId.get(q.id);
              const busy = manage.batch.busy(q.id);
              const rate = rates.data?.get(q.id);
              const refs = sources.data?.byQuestion.get(q.id);
              return (
                <li className="hb-panel hb-card" key={q.id} data-pool-question-id={q.id}>
                  <div className="hb-row hb-note">
                    <Checkbox
                      aria-label={'勾选第 ' + (i + 1) + ' 题'}
                      checked={checked}
                      onClick={(e) => manage.toggle(q.id, e.shiftKey)}
                      onKeyDown={(e) => {
                        if (e.shiftKey && e.key === ' ') {
                          e.preventDefault();
                          if (!e.repeat) manage.toggle(q.id, true);
                        }
                      }}
                    />
                    {q.knowledgePoints.map((tag) => (
                      <span className="hb-tag" key={tag}>
                        {tag}
                      </span>
                    ))}
                    <span className={difficulty(q) === '压轴' ? 'hb-tag hb-warn' : 'hb-note'}>
                      {difficulty(q)}
                    </span>
                    <span>{category(q)}</span>
                    <span>{refs?.at(-1)?.title ?? (q.usageCount ? '关联试卷' : '独立录题')}</span>
                    <span className="ml-auto">
                      本班错误率{' '}
                      <b className={rate && rate.missed / rate.count >= 0.3 ? 'hb-risk' : ''}>
                        {rate
                          ? percentage(rate.missed, rate.count)
                          : classroom && feed.isSuccess && (!batches.length || rates.isSuccess)
                            ? '未考'
                            : '—'}
                      </b>
                    </span>
                    <span>组卷 {q.usageCount} 次</span>
                  </div>
                  {q.matchMeta && (
                    <small>
                      {q.matchMeta.label} {q.matchMeta.score}%
                    </small>
                  )}
                  <Question q={q} answers={solution === q.id} />
                  <div className="hb-between">
                    <div className="hb-row hb-note">
                      {q.defaultMaxScore} 分 · {getPoolStatusMeta(q.poolStatus).label}
                      {q.answerSource === 'ai_generated' && <span className="hb-tag hb-warn">AI 拟答</span>}
                      <QuestionReferencePill
                        usageCount={q.usageCount}
                        open={reference === q.id}
                        onToggle={() => setReference(reference === q.id ? '' : q.id)}
                      />
                      <button
                        disabled={busy}
                        aria-label={'删除第 ' + (i + 1) + ' 题'}
                        onClick={(e) => manage.prepare('delete', e.currentTarget, [q])}
                      >
                        <Trash2 size={14} />
                      </button>
                    </div>
                    <div className="hb-actions">
                      {q.poolStatus === 'candidate' && (
                        <button className="hb-link" disabled={busy} onClick={() => manage.verify(q)}>
                          确认入库
                        </button>
                      )}
                      <button className="hb-link" onClick={() => setSolution(solution === q.id ? '' : q.id)}>
                        {solution === q.id ? '收起解析' : '查看解析'}
                      </button>
                      <button className="hb-link" disabled={busy} onClick={() => setEditing(q)}>
                        校题与标签
                      </button>
                      {(q.figureImageKey || q.figureSvg || requiresReview(q)) && (
                        <>
                          <button className="hb-link" disabled={busy} onClick={() => setReview(q)}>
                            {requiresReview(q) ? '待审矢量图' : '审矢量图'}
                          </button>
                          <button
                            className="hb-link"
                            aria-label="AI 矢量重绘"
                            title="AI 矢量重绘"
                            disabled={busy || redraws.pending.includes(q.id)}
                            onClick={(e) => {
                              redrawTrigger.current = e.currentTarget;
                              setRedraw(q);
                            }}
                          >
                            {redraws.pending.includes(q.id) ? '配图重绘中…' : <PencilRuler size={15} />}
                          </button>
                        </>
                      )}
                      <button
                        className="hb-link"
                        onClick={() => {
                          reset();
                          setSimilar(q);
                        }}
                      >
                        找相似题
                      </button>
                      <button
                        className={checked ? 'hb-btn' : 'hb-btn hb-primary'}
                        aria-pressed={checked}
                        onClick={() => manage.toggle(q.id, false)}
                      >
                        {checked ? '已入篮' : '+ 加入试题篮'}
                      </button>
                    </div>
                  </div>
                  <QuestionReferences question={q} open={reference === q.id} />
                  {job?.error && (
                    <div role="alert" className="hb-risk">
                      <span>{job.error}</span>
                      {job.action === '删除题目' ? (
                        <button
                          className="hb-link"
                          onClick={(e) => manage.prepare('delete', e.currentTarget, [q])}
                        >
                          重试删除
                        </button>
                      ) : (
                        <button className="hb-link" onClick={() => manage.verify(q)}>
                          重试入库
                        </button>
                      )}
                    </div>
                  )}
                </li>
              );
            })}
          </ul>
          {count > pageSize && (
            <div className="hb-between" data-slot="pool-pagination">
              <button
                className="hb-btn"
                disabled={!offset || page.isFetching}
                onClick={() => resetFocus(offset - pageSize)}
              >
                上一页
              </button>
              第 {offset / pageSize + 1} / {Math.ceil(count / pageSize)} 页
              <button
                className="hb-btn"
                disabled={offset + pageSize >= count || page.isFetching}
                onClick={() => resetFocus(offset + pageSize)}
              >
                下一页
              </button>
            </div>
          )}
        </section>
        <section aria-label="试题篮" className="hb-stack hb-cart">
          <div className="hb-panel hb-stack">
            <div className="hb-between">
              <h2 className="hb-row">
                <ShoppingBasket size={19} />
                试题篮
              </h2>
              <b className="hb-tag">{ready.length} 题</b>
            </div>
            {sections.map((s) => (
              <div key={s.kind} className="hb-between hb-cartline">
                <b>{s.kind}</b>
                <span>{s.items.length} 题</span>
                <span>{total(s.items)} 分</span>
                <button
                  aria-label={'清空' + s.kind}
                  onClick={() => {
                    const next = new Map(selectedMap);
                    for (const item of s.items) next.delete(item.q.id);
                    setSelectedMap(next);
                  }}
                >
                  <Trash2 size={14} />
                </button>
              </div>
            ))}
            {!ready.length && <p className="hb-note">从题库加入试题</p>}
            <div className="hb-between hb-cartline">
              总分{' '}
              <span>
                <strong>{score}</strong> 分
              </span>
            </div>
            <button
              className="hb-btn hb-primary"
              disabled={!ready.length || ready.length > 200 || ready.some((q) => manage.batch.busy(q.id))}
              onClick={() => {
                resetFocus();
                setBuilding(ready);
              }}
            >
              进入组卷中心 →
            </button>
            {ready.length > 200 && <p className="hb-risk">一张试卷最多 200 题</p>}
          </div>
          <div className="hb-stack hb-note">
            {classroom && (
              <Select
                value={classroom.id}
                aria-label="统计班级"
                options={(classes.data ?? []).map((c) => ({ value: c.id, label: c.name }))}
                onValueChange={(id) => {
                  setRoom(id);
                  resetFocus();
                }}
              />
            )}
            <p>高频错题按本班未满分题次占比 ≥ 30% 筛选。出门考按试卷或测评标题识别。</p>
            <p>无难度标签时按原分值估算，4 分及以下为基础，10 分及以上为压轴。</p>
            {(sources.isError || rates.isError || feed.isError || all.isError) && (
              <p role="alert">部分历史数据读取失败，筛选结果可能不完整。</p>
            )}
          </div>
        </section>
      </div>
      {editing && (
        <EditQuestion
          q={editing === 'new' ? undefined : editing}
          close={() => setEditing(undefined)}
          update={update}
        />
      )}
      <PoolPhotoCaptureDialog
        open={photo}
        onOpenChange={setPhoto}
        papers={papers}
        onCreated={() => refreshSharedQuestion(client)}
      />
      <AssemblePaperModal
        open={quick}
        onOpenChange={setQuick}
        items={ready.map((q) => ({ ...q, questionId: q.id }))}
        defaultTitle={'精选练习卷（' + ready.length + ' 题）'}
        onAssembled={(res) => {
          refreshSharedQuestion(client);
          setSelectedMap(new Map());
          push('已生成「' + res.paper.title + '」（共 ' + res.questions.length + ' 题）', 'success', {
            action: { label: '编辑试卷', onClick: () => navigate('/papers/' + res.paper.id) },
          });
        }}
      />
      {review && (
        <ModalDialog open title="审矢量图" onClose={() => setReview(undefined)}>
          <div className="hb-work hb-stack">
            <Question q={review} />
            {needsVector(review) && <p className="hb-risk">请先重绘缺失的矢量图，或打开引用试卷重框。</p>}
            <QuestionReferences question={review} open={review.usageCount > 0} />
            <div className="hb-row">
              <button
                className="hb-btn"
                onClick={() => {
                  setReview(undefined);
                  setRedraw(review);
                }}
              >
                重新绘制
              </button>
              {review.poolStatus === 'candidate' && (
                <button
                  className="hb-btn hb-primary"
                  disabled={needsVector(review)}
                  onClick={() => {
                    manage.verify(review);
                    setReview(undefined);
                  }}
                >
                  核对无误，确认入库
                </button>
              )}
            </div>
          </div>
        </ModalDialog>
      )}
      <RedrawFigureModal
        targetId={redraw?.id}
        title={redraw?.usageCount ? 'AI 矢量重绘配图（将同步更新引用试卷与关联错题配图）' : 'AI 矢量重绘配图'}
        returnFocus={() => (redrawTrigger.current?.isConnected ? redrawTrigger.current : search.current)}
        open={!!redraw}
        onOpenChange={(open) => {
          if (!open) setRedraw(undefined);
        }}
        initialFigureKind={redraw?.figureKind}
        onSubmit={(id, input, signal) => api.redrawPoolQuestionFigure(id, input, { signal })}
        onBackgroundStart={(task) => redraws.start(task, applyRedraw)}
        onSuccess={applyRedraw}
      />
      <QuestionDeleteDialog
        open={deleting}
        rows={deleting ? manage.plan!.targets : []}
        allPageItems={items}
        busySkipped={deleting ? manage.plan!.skipped : []}
        inBasketIds={new Set(selectedMap.keys())}
        onCloseAutoFocus={manage.onCloseAutoFocus}
        onCancel={manage.cancel}
        onConfirm={manage.confirmDelete}
      />
      <ConfirmDialog
        open={verifying}
        onCloseAutoFocus={manage.onCloseAutoFocus}
        onOpenChange={(open) => {
          if (!open) manage.cancel();
        }}
        title={'确认将 ' + (manage.plan?.targets.length ?? 0) + ' 道题入库？'}
        description="以下待确认题目将标记为已入库，已有试卷的内容和分值保持原样。"
        tone="brand"
        confirmLabel="确认入库"
        onConfirm={manage.confirmVerify}
      >
        {verifying &&
          manage.plan?.skipped.map((q) => (
            <p key={q.id}>
              已跳过「{q.stemLatex}」· {getPoolStatusMeta(q.poolStatus).label}
            </p>
          ))}
        {verifying &&
          manage.plan?.targets.map((q) => (
            <p key={q.id}>
              本页第 {items.findIndex((item) => item.id === q.id) + 1} 题 · {q.stemLatex}
            </p>
          ))}
      </ConfirmDialog>
    </div>
  );
}
