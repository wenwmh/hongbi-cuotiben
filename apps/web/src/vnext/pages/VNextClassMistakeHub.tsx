import { Link } from 'react-router-dom';
import { ArrowLeft } from 'lucide-react';
import {
  classMistakeClient,
  type ClassMistakeClient,
  type SourceFilter,
} from '../api/mistakes';
import { ClassMistakeList } from './ClassMistakeList';
import { StudentMistakeDrilldown } from './StudentMistakeDrilldown';
import { useClassMistakeHub } from './useClassMistakeHub';
import '../styles/workspace.css';
import '../styles/vnext-pages.css';

const sourceOptions: [SourceFilter, string][] = [
  ['all', '全部来源'],
  ['homework', '平时作业'],
  ['exit_ticket', '出门考'],
];

export function VNextClassMistakeHub({ client = classMistakeClient }: { client?: ClassMistakeClient }) {
  const {
    view, setSelectedTermId, source, setSource, className, terms,
    effectiveTermId, hubValid, activeHub, loadingHub, selectedIds, validSelectedCount,
    studentId, ledger, loadingLedger, eligibleDrillMistakes, busy, failed, notice,
    retryHub, handleSwitchView, handleSelectStudent, toggleQuestion, handleAssemble, handlePersonalDrill,
  } = useClassMistakeHub(client);

  return (
    <main className="vn-workspace">
      <header className="vn-toolbar">
        <div>
          <Link to="/assessments" aria-label="返回阅卷列表"><ArrowLeft size={18} /></Link>
          <strong>{className ? `${className} · 错题中心` : '班级错题中心'}</strong>
        </div>
        <nav aria-label="错题视图">
          {view === 'class' ? <span aria-current="page">班级高频共性错题</span>
            : <button type="button" onClick={() => handleSwitchView('class')}>班级高频共性错题</button>}
          {view === 'student' ? <span aria-current="page">按学生穿透</span>
            : <button type="button" onClick={() => handleSwitchView('student')}>按学生穿透</button>}
        </nav>
        {view === 'class' ? (
          <button
            type="button"
            className="vn-primary vn-btn"
            disabled={busy || !hubValid || validSelectedCount === 0}
            onClick={() => void handleAssemble()}
          >
            一键组讲评卷{validSelectedCount > 0 ? ` (${validSelectedCount})` : ''}
          </button>
        ) : (
          <button
            type="button"
            className="vn-primary vn-btn"
            disabled={busy || eligibleDrillMistakes.length === 0}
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
            <button type="button" className="vn-btn" onClick={() => void retryHub()}>
              重试
            </button>
          </div>
        )}
        {terms.length > 0 && (
          <div className="vn-filter-row" role="region" aria-label="季度与来源筛选">
            <select
              className="vn-select"
              aria-label="选择季度或学期"
              value={effectiveTermId}
              onChange={e => setSelectedTermId(e.target.value)}
            >
              {terms.map(t => <option key={t.id} value={t.id}>{t.name}</option>)}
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
        )}
        {loadingHub && !failed && <p className="vn-empty" role="status">正在加载班级错题…</p>}
        {activeHub && (view === 'class' ? (
          <ClassMistakeList
            items={activeHub.class_mistakes}
            selectedIds={selectedIds}
            disabled={!hubValid}
            onToggle={toggleQuestion}
          />
        ) : (
          <StudentMistakeDrilldown
            students={activeHub.students}
            selectedStudentId={studentId}
            ledger={ledger}
            loading={loadingLedger}
            onSelectStudent={handleSelectStudent}
          />
        ))}
      </div>
    </main>
  );
}

export function Component() {
  return <VNextClassMistakeHub />;
}
