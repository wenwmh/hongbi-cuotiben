import { useEffect, useMemo, useRef, useState } from 'react';
import { X } from 'lucide-react';
import { VersionConflict } from '../api/client';
import { buildFigureTargets, type TargetPanel } from '../api/figureEligibility';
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
  onUpdated: (next: LibraryQuestion) => boolean;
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

  const targets = useMemo(
    () => buildFigureTargets(question.figures as TargetPanel[], question.parts),
    [question.figures, question.parts],
  );
  const [primaryId, setPrimaryId] = useState(initialPrimary);
  const [secondaryIds, setSecondaryIds] = useState<string[]>(initialSecondary);
  const [targetKey, setTargetKey] = useState(targets[0]?.key ?? '');
  const [instruction, setInstruction] = useState('');
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState('');
  const [error, setError] = useState('');

  const mountedRef = useRef(true);
  const opLockRef = useRef(false);
  const mutationSeqRef = useRef(0);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      opLockRef.current = false;
      mutationSeqRef.current += 1;
    };
  }, []);

  const reviewCards = useMemo(() => toFigureReviewCards(question), [question]);
  const selectedTarget = targets.find(t => t.key === targetKey) ?? targets[0];

  function toggleSecondary(nodeId: string) {
    setSecondaryIds(prev => (prev.includes(nodeId) ? prev.filter(id => id !== nodeId) : [...prev, nodeId]));
  }

  async function handleConflict(seq: number) {
    setError('题目版本已更新，请按最新内容重新操作。');
    try {
      await onReload();
    } catch {
      if (mountedRef.current && seq === mutationSeqRef.current) {
        setError('题目版本已更新，但刷新失败，请重试。');
      }
    }
  }

  async function saveTags() {
    if (opLockRef.current) return;
    opLockRef.current = true;
    const seq = ++mutationSeqRef.current;
    const targetId = question.id;
    const baseVersion = question.version;
    setBusy(true);
    setError('');
    setFeedback('');
    try {
      const cleanedSecondary = secondaryIds.filter(id => id !== primaryId);
      const next = await client.updateTags(targetId, {
        primary_node_id: primaryId || null,
        secondary_node_ids: cleanedSecondary,
        expected_version: baseVersion,
      });
      if (!mountedRef.current || seq !== mutationSeqRef.current) return;
      if (next.id !== targetId || next.version < baseVersion) return;
      if (onUpdated(next)) setFeedback('考点标签已保存');
    } catch (err) {
      if (!mountedRef.current || seq !== mutationSeqRef.current) return;
      if (err instanceof VersionConflict) await handleConflict(seq);
      else setError('保存标签失败，请重试。');
    } finally {
      if (mountedRef.current && seq === mutationSeqRef.current) {
        opLockRef.current = false;
        setBusy(false);
      }
    }
  }

  async function handleDecide(input: Decision<FigureChoice>) {
    if (opLockRef.current) throw new Error('operation_in_progress');
    opLockRef.current = true;
    const seq = ++mutationSeqRef.current;
    const targetId = question.id;
    const baseVersion = question.version;
    setBusy(true);
    setError('');
    setFeedback('');
    try {
      const next = await client.decideFigure(targetId, input);
      if (!mountedRef.current || seq !== mutationSeqRef.current) {
        throw new Error('stale_decision_context');
      }
      if (next.id !== targetId || next.version < baseVersion || !onUpdated(next)) {
        throw new Error('stale_decision_version');
      }
      setFeedback('配图审校已更新');
    } finally {
      if (mountedRef.current && seq === mutationSeqRef.current) {
        opLockRef.current = false;
        setBusy(false);
      }
    }
  }

  async function handleRedraw(event: React.FormEvent) {
    event.preventDefault();
    const text = instruction.trim();
    if (!text || !selectedTarget || opLockRef.current) return;
    opLockRef.current = true;
    const seq = ++mutationSeqRef.current;
    const targetId = question.id;
    const baseVersion = question.version;
    setBusy(true);
    setError('');
    setFeedback('');
    try {
      const next = await client.redrawFigure(targetId, {
        figure_id: selectedTarget.figure_id,
        scope: selectedTarget.scope,
        part_id: selectedTarget.part_id,
        option_key: selectedTarget.option_key,
        panel_index: selectedTarget.panel_index,
        instruction: text,
        expected_version: baseVersion,
      });
      if (!mountedRef.current || seq !== mutationSeqRef.current) return;
      if (next.id !== targetId || next.version < baseVersion) return;
      if (onUpdated(next)) {
        setInstruction('');
        setFeedback('已提交定向重绘指令');
      }
    } catch (err) {
      if (!mountedRef.current || seq !== mutationSeqRef.current) return;
      if (err instanceof VersionConflict) await handleConflict(seq);
      else setError('发起增量重绘失败，请重试。');
    } finally {
      if (mountedRef.current && seq === mutationSeqRef.current) {
        opLockRef.current = false;
        setBusy(false);
      }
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
              disabled={busy}
              value={primaryId}
              onChange={e => setPrimaryId(e.target.value)}
            >
              <option value="">未指定</option>
              {taxonomy.map(n => <option key={n.id} value={n.id}>{n.name}</option>)}
            </select>
          </label>
          <div className="vn-tags" role="group" aria-label="副考点选择">
            {taxonomy.filter(n => n.id !== primaryId).map(n => (
              <label key={n.id} className="vn-check-label">
                <input
                  type="checkbox"
                  disabled={busy}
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
          {targets.length === 0 ? (
            <p className="vn-empty">当前题目暂无配图，无需修图。</p>
          ) : (
            <form className="vn-filter-row" onSubmit={e => void handleRedraw(e)}>
              <select
                className="vn-select"
                aria-label="选择修图面板"
                disabled={busy}
                value={selectedTarget?.key ?? ''}
                onChange={e => setTargetKey(e.target.value)}
              >
                {targets.map(t => (
                  <option key={t.key} value={t.key}>{t.label}</option>
                ))}
              </select>
              <input
                type="text"
                className="vn-input"
                aria-label="增量修图指令"
                disabled={busy}
                placeholder="输入一句话说明修改点，如：把角 B 标为 60°"
                value={instruction}
                onChange={e => setInstruction(e.target.value)}
              />
              <button type="submit" className="vn-btn" disabled={busy || !instruction.trim()}>
                发起增量重绘
              </button>
            </form>
          )}
        </section>
      </div>
    </div>
  );
}
