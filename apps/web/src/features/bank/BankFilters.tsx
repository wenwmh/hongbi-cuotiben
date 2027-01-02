import { TaxonomyTree } from './TaxonomyTree';
import { Link } from 'react-router-dom';
import { paperTabPath } from './usePaperList';
import { ImageOff, Layers, ScanLine } from 'lucide-react';
import { defaults, type BankState } from './useBank';

export function BankFilters({ bank }: { bank: BankState }) {
  const {
    papers, filters, setFilters, byPaper, setByPaper, sources, page, all, waiting, missingCount,
    filter, reset,
  } = bank;
  const scopedTotal = all.data
    ? filters.status === 'all'
      ? all.data.total
      : all.data.items.filter((q) => q.poolStatus === filters.status).length
    : page.data?.total;
  return (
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
        aria-pressed={!filters.topic && !filters.paper && !filters.pending && !filters.missing}
        onClick={reset}
      >
        <Layers size={15} />
        全部题目<span>{scopedTotal}</span>
      </button>
      <div className="hb-branches">
        {byPaper
          ? papers.map((p) => (
              <button
                className="hb-option"
                key={p.id}
                aria-pressed={filters.paper === p.id}
                onClick={() => filter({ paper: p.id, topic: '', pending: false, missing: false })}
              >
                {p.title}
                <span>{sources.count(p.id)}</span>
              </button>
            ))
          : <TaxonomyTree
              selected={filters.topic}
              select={(topic) => filter({ topic, paper: '', pending: false, missing: false })}
            />}
      </div>
      <h3>校题工作区</h3>
      <button
        className="hb-option"
        aria-pressed={filters.pending}
        onClick={() => {
          reset();
          setFilters({ ...defaults, status: 'all', pending: true });
        }}
      >
        <ScanLine size={16} />
        待审矢量图<span className="hb-risk">{waiting}</span>
      </button>
      {missingCount > 0 && (
        <button
          className="hb-option"
          aria-pressed={filters.missing}
          onClick={() => {
            reset();
            setFilters({ ...defaults, status: 'all', missing: true });
          }}
        >
          <ImageOff size={16} />
          缺配图<span className="hb-risk">{missingCount}</span>
        </button>
      )}
      <Link className="hb-link" to={paperTabPath('search', bank.classId)}>
        题干 / 图片查重 →
      </Link>
    </nav>
  );
}
