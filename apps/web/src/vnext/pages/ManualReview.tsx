import { paperLabel } from '../api/paperOrder';
import { useState } from 'react';
import type { AssessmentClient } from '../api/client';
import type { Outcome, Participant, Workspace } from '../api/assessment';
import { MathText } from '@/components/MathText';
import { EvidenceStage } from '../components/EvidenceStage';
import type { Change } from './useAssessment';

interface Props {
  person: Participant;
  version: number;
  leaf: Workspace['leaves'][number];
  client: AssessmentClient;
  busy: boolean;
  change: Change;
}

export function ManualReview({ person, version, leaf, client, busy, change }: Props) {
  const [outcome, setOutcome] = useState<Outcome>('correct');
  const [points, setPoints] = useState('');
  const max = leaf.max_units;
  const partial = outcome === 'partial' && max != null;

  function save() {
    if (!person.attempt_id || !person.run_id) return;
    const earned = max == null ? null : partial ? Math.round(Number(points) * 100) : outcome === 'correct' ? max : 0;
    void change('grades', {
      attempt_id: person.attempt_id, run_id: person.run_id, scoring_leaf_id: leaf.scoring_leaf_id,
      expected_version: version, outcome, earned_units: earned, reason: '人工核对',
    });
  }

  return (
    <div className="vn-deck">
      <EvidenceStage load={client.evidence} allowZoom
        pages={person.pages.map((id, i) => ({ id, caption: `第 ${i + 1} 页` }))} />
      <form className="vn-judgment" onSubmit={event => { event.preventDefault(); save(); }}>
        <div className="vn-focus">
          <p className="vn-caption">{person.label} · {paperLabel(leaf)}</p>
          <h1>{version ? '请重新判分' : '请判分'}</h1>
          <div className="vn-standard"><span>评分依据</span><MathText text={leaf.standard} /></div>
          <select aria-label="判定" value={outcome} disabled={busy} onChange={e => setOutcome(e.target.value as Outcome)}>
            <option value="correct">正确</option>
            <option value="wrong">错误</option>
            <option value="blank">空白</option>
            {(max == null || max > 1) && <option value="partial">部分正确</option>}
          </select>
          {partial && <input type="number" disabled={busy} required aria-label="得分" value={points} step="0.01" min="0.01"
            max={(max - 1) / 100} onChange={e => setPoints(e.target.value)} />}
          <button type="submit" disabled={busy} className="vn-primary">确认判分</button>
        </div>
      </form>
    </div>
  );
}
