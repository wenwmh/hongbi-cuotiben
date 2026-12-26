import { MathText } from '@/components/MathText';
import {
  masteryLabel,
  sourceLabel,
  type MasteryState,
  type StudentMistakeItem,
} from '../api/mistakes';
import { QuestionFigureRenderer } from '../components/QuestionFigureRenderer';
import { studentPanels } from '../components/figureSource';

interface Props {
  item: StudentMistakeItem;
  showAnswers: boolean;
  index: number;
  total: number;
  busy: boolean;
  onUpdateMastery: (next: MasteryState) => void;
}

const badgeClass: Record<MasteryState, string> = {
  pending: 'vn-tag vn-badge-pending',
  practicing: 'vn-tag vn-badge-practicing',
  mastered: 'vn-tag vn-badge-mastered',
};

export function StudentPracticeCard({
  item,
  showAnswers,
  index,
  total,
  busy,
  onUpdateMastery,
}: Props) {
  const panels = studentPanels({ id: item.mistake_id, figures: item.figures, options: item.options, parts: item.parts });

  return (
    <article
      className={item.mastery_state === 'pending' ? 'vn-qcard vn-qcard-accent' : 'vn-qcard'}
      aria-label={`第 ${index + 1} 题`}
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
        </div>
        <span>第 {index + 1} / {total} 题 · 原错 {item.wrong_count} 次</span>
      </header>

      <div><MathText text={item.stem} /></div>

      <QuestionFigureRenderer
        figures={panels}
        options={item.options}
        parts={item.parts}
        option_layout={item.option_layout}
        option_media_mode={item.option_media_mode}
      />

      {showAnswers && (item.answer || item.analysis || item.rubric?.length || item.teacher_comment) && (
        <section className="vn-answer-panel" aria-label="参考答案与讲解">
          {item.answer && (
            <div>
              <strong>标准答案：</strong>
              <MathText text={item.answer} />
            </div>
          )}
          {item.analysis && (
            <div>
              <strong>题目解析：</strong>
              <MathText text={item.analysis} />
            </div>
          )}
          {item.rubric && item.rubric.length > 0 && (
            <div>
              <strong>评分要点：</strong>
              <ul>
                {item.rubric.map((step, i) => (
                  <li key={i}>{step}</li>
                ))}
              </ul>
            </div>
          )}
          {item.teacher_comment && (
            <div>
              <strong>教师评语：</strong>
              <span>{item.teacher_comment}</span>
            </div>
          )}
        </section>
      )}

      <div className="vn-filter-row">
        {item.mastery_state !== 'mastered' ? (
          <button
            type="button"
            className="vn-primary vn-btn"
            disabled={busy}
            onClick={() => onUpdateMastery('mastered')}
          >
            标记已掌握
          </button>
        ) : (
          <button
            type="button"
            className="vn-primary vn-btn"
            disabled={busy}
            onClick={() => onUpdateMastery('practicing')}
          >
            放回巩固中
          </button>
        )}
        {item.mastery_state === 'pending' && (
          <button
            type="button"
            className="vn-btn"
            disabled={busy}
            onClick={() => onUpdateMastery('practicing')}
          >
            先记为巩固中
          </button>
        )}
      </div>
    </article>
  );
}
