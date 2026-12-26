import { MathText } from '@/components/MathText';
import { paperEligibilityReason } from '../api/figureEligibility';
import {
  masteryLabel,
  sourceLabel,
  type MasteryState,
  type StudentMistakeSummary,
  type StudentTermLedger,
} from '../api/mistakes';
import { QuestionFigureRenderer } from '../components/QuestionFigureRenderer';
import type { RenderPanel } from '../components/figureSource';

interface Props {
  students: StudentMistakeSummary[];
  selectedStudentId: string | null;
  ledger?: StudentTermLedger;
  loading: boolean;
  onSelectStudent: (studentId: string) => void;
}

const badgeClass: Record<MasteryState, string> = {
  pending: 'vn-tag vn-badge-pending',
  practicing: 'vn-tag vn-badge-practicing',
  mastered: 'vn-tag vn-badge-mastered',
};

export function StudentMistakeDrilldown({
  students,
  selectedStudentId,
  ledger,
  loading,
  onSelectStudent,
}: Props) {
  if (students.length === 0) {
    return <p className="vn-empty">当前筛选条件下暂无学生错题档案。</p>;
  }

  return (
    <div className="vn-drill-grid">
      <aside className="vn-sidebar" aria-label="学生名单">
        <h2>选择学生</h2>
        <ul className="vn-tree">
          {students.map(student => (
            <li key={student.student_id}>
              <button
                type="button"
                className="vn-tree-node"
                aria-current={selectedStudentId === student.student_id ? 'true' : undefined}
                onClick={() => onSelectStudent(student.student_id)}
              >
                <span>{student.student_name}</span>
                <span className="vn-tree-count">
                  {student.total_mistakes} 题 · 待二刷 {student.pending_count}
                </span>
              </button>
            </li>
          ))}
        </ul>
      </aside>

      <section className="vn-card-list" aria-label="学生个人季度错题本">
        {loading && <p className="vn-empty" role="status">正在读取个人季度错题…</p>}
        {!loading && ledger && ledger.mistakes.length === 0 && (
          <p className="vn-empty">{ledger.student_name} 在当前季度与来源下暂无错题。</p>
        )}
        {!loading && ledger && ledger.mistakes.map(item => {
          const ineligibleReason = paperEligibilityReason(item);
          return (
            <article
              key={item.mistake_id}
              className={item.mastery_state === 'pending' ? 'vn-qcard vn-qcard-accent' : 'vn-qcard'}
            >
              <header className="vn-qcard-head">
                <div className="vn-tags">
                  <span className="vn-tag vn-tag-primary">{item.primary_tag_name}</span>
                  {item.sources.map(src => (
                    <span key={src} className="vn-tag">{sourceLabel[src]}</span>
                  ))}
                  <span className={badgeClass[item.mastery_state]}>
                    {masteryLabel[item.mastery_state]}
                  </span>
                  {ineligibleReason && (
                    <span className="vn-tag vn-badge-practicing">{ineligibleReason}</span>
                  )}
                </div>
                <div className="vn-metrics-inline">
                  <span>原错次数 <strong>{item.wrong_count} 次</strong></span>
                </div>
              </header>
              <div><MathText text={item.stem} /></div>
              <QuestionFigureRenderer
                figures={item.figures as RenderPanel[]}
                options={item.options}
                parts={item.parts}
                option_layout={item.option_layout}
                option_media_mode={item.option_media_mode}
              />
            </article>
          );
        })}
      </section>
    </div>
  );
}
