import { MathText } from '@/components/MathText';
import { paperEligibilityReason } from '../api/figureEligibility';
import { sourceLabel, type ClassMistakeItem } from '../api/mistakes';
import { QuestionFigureRenderer } from '../components/QuestionFigureRenderer';
import type { RenderPanel } from '../components/figureSource';

interface Props {
  items: ClassMistakeItem[];
  selectedIds: Set<string>;
  disabled?: boolean;
  onToggle: (questionId: string) => void;
}

export function ClassMistakeList({ items, selectedIds, disabled = false, onToggle }: Props) {
  if (items.length === 0) {
    return <p className="vn-empty">当前季度与来源下暂无班级共性错题。</p>;
  }

  return (
    <section className="vn-card-list" aria-label="班级高频共性错题列表">
      {items.map(item => {
        const ineligibleReason = paperEligibilityReason(item);
        const checked = !ineligibleReason && selectedIds.has(item.question_id);
        return (
          <article key={item.question_id} className="vn-qcard vn-qcard-accent">
            <header className="vn-qcard-head">
              <label className="vn-check-label">
                <input
                  type="checkbox"
                  checked={checked}
                  disabled={disabled || Boolean(ineligibleReason)}
                  aria-label={`勾选讲评题：${item.primary_tag_name}`}
                  onChange={() => !ineligibleReason && onToggle(item.question_id)}
                />
                <span className="vn-tag vn-tag-primary">{item.primary_tag_name}</span>
              </label>
              <div className="vn-tags">
                {item.sources.map(src => (
                  <span key={src} className="vn-tag">{sourceLabel[src]}</span>
                ))}
                {ineligibleReason && (
                  <span className="vn-tag vn-badge-practicing">{ineligibleReason}</span>
                )}
              </div>
              <div className="vn-metrics-inline">
                <span>错误人数 <strong>{item.wrong_student_count} 人</strong></span>
                <span>错误次数 <strong>{item.wrong_count} 次</strong></span>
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
  );
}
