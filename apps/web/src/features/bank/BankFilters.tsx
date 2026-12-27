import { Link } from 'react-router-dom';
import { paperTabPath } from './usePaperList';
import { Layers, ScanLine } from 'lucide-react';
import { defaults, type BankState } from './useBank';

export function BankFilters({ bank }: { bank: BankState }) {
  const {
    papers, filters, setFilters, byPaper, setByPaper, sources, page, all, tags, waiting, filter,
    reset,
  } = bank;
  return (
    <>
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
        <Link className="hb-link" to={paperTabPath('search', bank.classId)}>
          题干 / 图片查重 →
        </Link>
      </nav>
    </>
  );
}
