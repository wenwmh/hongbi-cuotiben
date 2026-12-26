import { paperLabel, paperOrder } from '../api/paperOrder';
import { AnswerCollection } from './AnswerCollection';
import { useState } from 'react';
import { Eye, EyeOff, Send, Undo2 } from 'lucide-react';
import type { Participant, Workspace } from '../api/assessment';
import { outcomeText } from '../components/decisions';
import type { Change } from './useAssessment';

interface Props {
  data: Workspace;
  change: Change;
  busy: boolean;
}

// The teacher endpoint has no student session or released item body.
// Project only the scoring fields permitted on the student side.
function ResultPreview({ person, data }: { person: Participant; data: Workspace }) {
  const byLeaf = new Map(person.results.map(row => [row.scoring_leaf_id, row]));
  const results = paperOrder(data).flatMap(leaf => {
    const row = byLeaf.get(leaf.scoring_leaf_id);
    return row ? [{
      key: leaf.scoring_leaf_id, label: paperLabel(leaf), outcome: outcomeText[row.outcome],
      earned: row.earned_units, max: leaf.max_units,
    }] : [];
  });
  return (
    <section className="vn-preview" aria-label="学生预览">
      <h2>学生预览</h2>
      <p>{data.show_answers ? '返还后可查看已公开的参考答案与解析。' : '仅显示判分结果。'}</p>
      {!results.length ? <p className="vn-empty">暂无作答结果</p> :
        <table>
          <thead><tr><th>评分项</th><th>判定</th><th>得分</th></tr></thead>
          <tbody>
            {results.map((row) => (
              <tr key={row.key}>
                <td>{row.label}</td>
                <td>{row.outcome}</td>
                <td>{row.earned == null || row.max == null ? '—' : `${row.earned / 100} / ${row.max / 100}`}</td>
              </tr>
            ))}
          </tbody>
        </table>
      }
    </section>
  );
}

function status(p: Participant) {
  if (p.return_no) return '已返还';
  if (p.exemption) return '免交';
  if (!p.student_id) return '待认领';
  if (!p.attempt_id) return '未提交';
  return p.state === 'graded' ? '待返还' : '待批改';
}

export function ReturnsPanel({ data, change, busy }: Props) {
  const [selected, setSelected] = useState('');
  const people = data.participants;
  const person = people.find(p => p.participant_id === selected) ?? people[0];
  const collecting = data.delivery_mode === 'teacher_upload' &&
    (data.collection_state === 'open' || data.collection_state === 'reopened');
  const released = people.filter(p => p.return_no).length;
  const ready = person?.student_id && person.attempt_id && person.state === 'graded' &&
    data.collection_state === 'sealed';

  function publish() {
    if (!person?.attempt_id) return;
    void change(person.return_no ? 'withdraw' : 'return', {
      participant_id: person.participant_id, attempt_id: person.attempt_id,
      expected_return_no: person.return_no ?? 0, input_revision: data.input_revision,
    });
  }

  return (
    <div className="vn-sheet">
      <header>
        <h1>名单与收发</h1>
        <button type="button" role="switch" aria-label="全班公开答案" aria-checked={data.show_answers}
          disabled={busy} onClick={() => void change('visibility', { show_answers: !data.show_answers })}>
          {data.show_answers ? <Eye size={17} /> : <EyeOff size={17} />}
          {data.show_answers ? '全班答案已公开' : '全班答案已隐藏'}
        </button>
      </header>
      {collecting && <AnswerCollection data={data} change={change} busy={busy} />}
      {!person && !collecting && <p className="vn-empty">暂无学生</p>}
      {person && (
        <div className="vn-releases">
          <section>
            <h2>已返还 {released} / {people.length}</h2>
            <label htmlFor="vn-student">选择学生</label>
            <select id="vn-student" value={person.participant_id} disabled={busy}
              onChange={e => setSelected(e.target.value)}>
              {people.map((p, i) => (
                <option key={p.participant_id} value={p.participant_id}>
                  {i + 1}. {p.label || '未署名'} · {status(p)}
                </option>
              ))}
            </select>
            {!collecting && <button type="button" className="vn-primary" disabled={busy || (!person.return_no && !ready)} onClick={publish}>
              {person.return_no ? <Undo2 size={16} /> : <Send size={16} />}
              {person.return_no ? '撤回返还' : `返还给${person.label || '该生'}`}
            </button>}
          </section>
          <ResultPreview person={person} data={data} />
        </div>
      )}
    </div>
  );
}
