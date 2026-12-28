import { Link } from 'react-router-dom';
import { paperTabPath } from './usePaperList';
import { Camera, Upload, PenLine, Search } from 'lucide-react';
import { Switch } from '@/components/ui/controls';
import { PaperBuilder } from '../paper-builder/PaperBuilder';
import { useBank, type BankProps } from './useBank';
import './workspace.css';
import './bank.css';
import { BankFilters } from './BankFilters';
import { BankResults } from './BankResults';
import { Basket } from './Basket';
import { BankDialogs } from './BankDialogs';

const statuses = { all: '全部状态', verified: '已入库', candidate: '待确认', incomplete: '待补全' };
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

export function Bank(props: BankProps) {
  const bank = useBank(props);
  const {
    setSelectedMap, upload, query, setQuery, term, setTerm, filters, offset, setSimilar,
    setEditing, setPhoto, building, setBuilding, search, root, photos, remaining, classroom, feed,
    rates, page, custom, ranked, selected, resetFocus, filter,
  } = bank;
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
          <Link to={paperTabPath('papers', bank.classId)} className="hb-link">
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
        <BankFilters bank={bank} />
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
              <button className="hb-btn hb-outline" type="submit">
                <Search size={15} />
                搜索
              </button>
              <label className="hb-row hb-note">
                <Switch
                  disabled={!classroom || feed.isLoading || rates.isLoading}
                  checked={filters.hide}
                  onCheckedChange={(hide) => filter({ hide })}
                />
                隐藏已有判分的题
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
        <BankResults bank={bank} />
        </section>
        <Basket bank={bank} />
      </div>
      <BankDialogs bank={bank} />
    </div>
  );
}
