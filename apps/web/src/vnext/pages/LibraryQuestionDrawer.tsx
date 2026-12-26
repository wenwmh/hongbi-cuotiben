import { useMemo, useState } from 'react';
import { X } from 'lucide-react';
import {
  toFigureReviewCards,
  type FigureChoice,
  type LibraryClient,
  type LibraryQuestion,
  type TaxonomyNode,
} from '../api/libraryBank';
import { DecisionCardDeck } from '../components/DecisionCardDeck';
import type { Decision } from '../components/decisions';

interface Props {
  question: LibraryQuestion;
  taxonomy: TaxonomyNode[];
  client: LibraryClient;
  onUpdated: (next: LibraryQuestion) => void;
  onReload: () => Promise<void>;
  onClose: () => void;
}

export function LibraryQuestionDrawer({
  question,
  taxonomy,
  client,
  onUpdated,
  onReload,
  onClose,
}: Props) {
  const initialPrimary = question.tags.find(t => t.is_primary)?.node_id ?? '';
  const initialSecondary = question.tags.filter(t => !t.is_primary).map(t => t.node_id);

  const [primaryId, setPrimaryId] = useState(initialPrimary);
  const [secondaryIds, setSecondaryIds] = useState<string[]>(initialSecondary);
  const [panelIndex, setPanelIndex] = useState(question.figures[0]?.panel_index ?? 1);
  const [instruction, setInstruction] = useState('');
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState('');
  const [error, setError] = useState('');

  const reviewCards = useMemo(() => toFigureReviewCards(question), [question]);
  const panelIndexes = useMemo(() => {
    const unique = Array.from(new Set(question.figures.map(f => f.panel_index))).sort((a, b) => a - b);
    return unique.length ? unique : [1];
  }, [question.figures]);

  function toggleSecondary(nodeId: string) {
    setSecondaryIds(prev => (prev.includes(nodeId) ? prev.filter(id => id !== nodeId) : [...prev, nodeId]));
  }

  async function saveTags() {
    setBusy(true);
    setError('');
    setFeedback('');
    try {
      const cleanedSecondary = secondaryIds.filter(id => id !== primaryId);
      const next = await client.updateTags(question.id, {
        primary_node_id: primaryId || null,
        secondary_node_ids: cleanedSecondary,
      });
      onUpdated(next);
      setFeedback('考点标签已保存');
    } catch {
      setError('保存标签失败，请重试。');
    } finally {
      setBusy(false);
    }
  }

  async function handleDecide(input: Decision<FigureChoice>) {
    setError('');
    setFeedback('');
    const next = await client.decideFigure(question.id, input);
    onUpdated(next);
    setFeedback('配图审校已更新');
  }

  async function handleRedraw(event: React.FormEvent) {
    event.preventDefault();
    const text = instruction.trim();
    if (!text) return;
    setBusy(true);
    setError('');
    setFeedback('');
    try {
      const next = await client.redrawFigure(question.id, panelIndex, text);
      onUpdated(next);
      setInstruction('');
      setFeedback('已提交定向重绘指令');
    } catch {
      setError('发起增量重绘失败，请重试。');
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="vn-drawer-backdrop" role="dialog" aria-modal="true" aria-label="题目考点与配图审校">
      <div className="vn-drawer">
        <header className="vn-drawer-head">
          <h2>考点与配图审校</h2>
          <button type="button" className="vn-btn" aria-label="关闭抽屉" onClick={onClose}>
            <X size={16} /> 关闭
          </button>
        </header>

        {feedback && <p className="vn-notice" role="status">{feedback}</p>}
        {error && <p className="vn-alert" role="alert">{error}</p>}

        <section className="vn-section-box" aria-label="编辑考点标签">
          <h3>主 / 副考点标签</h3>
          <label>
            主考点
            <select
              className="vn-select"
              aria-label="主考点"
              value={primaryId}
              onChange={e => setPrimaryId(e.target.value)}
            >
              <option value="">未指定</option>
              {taxonomy.map(n => (
                <option key={n.id} value={n.id}>{n.name}</option>
              ))}
            </select>
          </label>
          <div className="vn-tags" role="group" aria-label="副考点选择">
            {taxonomy.filter(n => n.id !== primaryId).map(n => (
              <label key={n.id} className="vn-check-label">
                <input
                  type="checkbox"
                  checked={secondaryIds.includes(n.id)}
                  onChange={() => toggleSecondary(n.id)}
                />
                <span>{n.name}</span>
              </label>
            ))}
          </div>
          <div>
            <button type="button" className="vn-primary vn-btn" disabled={busy} onClick={() => void saveTags()}>
              保存考点标签
            </button>
          </div>
        </section>

        {reviewCards.length > 0 && (
          <section className="vn-section-box" aria-label="单面板矢量配图审校">
            <h3>矢量配图审校</h3>
            <DecisionCardDeck
              cards={reviewCards}
              loadPage={client.loadEvidence}
              onDecide={handleDecide}
              onConflict={onReload}
              disabled={busy}
            />
          </section>
        )}

        <section className="vn-section-box" aria-label="一句话定向增量修图">
          <h3>一句话增量修图</h3>
          <form className="vn-filter-row" onSubmit={e => void handleRedraw(e)}>
            <select
              className="vn-select"
              aria-label="选择修图面板"
              value={panelIndex}
              onChange={e => setPanelIndex(Number(e.target.value))}
            >
              {panelIndexes.map(idx => (
                <option key={idx} value={idx}>图 {idx}</option>
              ))}
            </select>
            <input
              type="text"
              className="vn-input"
              aria-label="增量修图指令"
              placeholder="输入一句话说明修改点，如：把角 B 标为 60°"
              value={instruction}
              onChange={e => setInstruction(e.target.value)}
            />
            <button type="submit" className="vn-btn" disabled={busy || !instruction.trim()}>
              发起增量重绘
            </button>
          </form>
        </section>
      </div>
    </div>
  );
}
