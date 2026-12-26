import { useLayoutEffect, useRef, useState } from 'react';
import { Check, Pause, X } from 'lucide-react';
import { MathText } from '@/components/MathText';
import { requestId, VersionConflict, type AssessmentClient } from '../api/client';
import { type Choice, type Decision, type ReviewCard, identity } from './decisions';
import { EvidenceStage } from './EvidenceStage';
import '../styles/workspace.css';
import '../styles/deck.css';

interface DeckProps<K extends Choice> {
  cards: ReviewCard<K>[];
  total?: number;
  loadPage: AssessmentClient['evidence'];
  onDecide: (input: Decision<K>) => Promise<void>;
  onConflict: () => Promise<void>;
  disabled?: boolean;
}

function editing(node: EventTarget | null) {
  return node instanceof Element && node.closest(
    'input, textarea, select, [contenteditable]:not([contenteditable="false"]), [role="textbox"], [role="combobox"]',
  );
}

// The parent supplies the authoritative queue. Acknowledged cards stay
// inert while a fresh workspace is loading, including during a slow retry.
export function DecisionCardDeck<K extends Choice>(props: DeckProps<K>) {
  const [message, setMessage] = useState('');
  const [ack, setAck] = useState<Set<string>>(new Set());
  const remaining = props.cards.filter(c => !ack.has(identity(c) + c.deferred));
  const card = remaining.find(c => !c.deferred) ?? remaining[0];
  const total = Math.max(props.total ?? props.cards.length, remaining.length);

  return (
    <div className="vn-deck">
      {card ? (
        <Judgment
          key={identity(card) + card.deferred}
          {...props}
          card={card}
          message={message}
          index={total - remaining.length + 1}
          total={total}
          clear={() => setMessage('')}
          accepted={() => setAck(previous => new Set(previous).add(identity(card) + card.deferred))}
          conflict={async () => {
            await props.onConflict();
            setMessage('这项判断已更新，请按最新内容重新核对。');
          }}
        />
      ) : <p className="vn-empty" role="status">本轮核对完成</p>}
    </div>
  );
}

function Judgment<K extends Choice>({
  card, message, index, total, loadPage, onDecide, disabled, clear, accepted, conflict,
}: DeckProps<K> & {
  card: ReviewCard<K>; message: string; index: number; total: number;
  clear: () => void; accepted: () => void; conflict: () => Promise<void>;
}) {
  const affirmative = card.options.find(o => o.key === card.affirmative);
  const defer = card.options.find(o => o.key === 'defer');
  const other = card.options.filter(o => o !== affirmative && o !== defer);
  const [expanded, setExpanded] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const pending = useRef(false);
  const active = useRef(false);
  const retry = useRef<Decision<K> | undefined>(undefined);
  const options = expanded || !affirmative ? card.options : [];
  const yesNo = affirmative && !expanded;
  const composing = useRef(false);
  const away = useRef(false);

  useLayoutEffect(() => {
    active.current = true;
    return () => { active.current = false; };
  }, []);

  async function choose(option: K) {
    if (!active.current || pending.current || disabled) return;
    pending.current = true;
    setBusy(true);
    clear();
    setError('');
    const input = retry.current?.option_key === option ? retry.current : {
      card_id: card.card_id, expected_version: card.expected_version, option_key: option, request_id: requestId(),
    };
    retry.current = input;
    try {
      await onDecide(input);
      if (active.current) accepted();
    } catch (err) {
      if (!active.current) return;
      if (err instanceof VersionConflict) {
        retry.current = undefined;
        try {
          await conflict();
        } catch {
          setError('内容已变化，暂时无法更新。请刷新后核对。');
          return;
        }
      } else {
        setError('尚未确认保存，请重试。');
      }
      pending.current = false;
      setBusy(false);
    }
  }

  // Rebind synchronously at commit, not after paint. An event from a removed
  // card cannot act on the newly focused card or a different version.
  useLayoutEffect(() => {
    const blur = () => { away.current = true; composing.current = false; };
    const focus = () => { away.current = false; };
    const start = () => { composing.current = true; };
    const end = () => { composing.current = false; };
    const keydown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey ||
          editing(event.target) || editing(document.activeElement)) return;
      if (away.current || event.isComposing || composing.current || event.keyCode === 229 || event.repeat || pending.current || disabled) {
        if (event.key === 'Enter') event.preventDefault();
        return;
      }
      const interactive = 'button,a,[role="button"]';
      if ((event.target instanceof Element && event.target.closest(interactive)) ||
          document.activeElement?.closest(interactive)) return;
      if (event.key === 'Escape') {
        setExpanded(false);
        return;
      }
      const target = event.key === 'Enter' && yesNo ? affirmative :
        /^[1-4]$/.test(event.key) ? card.options[Number(event.key) - 1] : undefined;
      if (target) {
        event.preventDefault();
        void choose(target.key);
      }
    };
    window.addEventListener('blur', blur);
    window.addEventListener('focus', focus);
    window.addEventListener('compositionstart', start);
    window.addEventListener('compositionend', end);
    window.addEventListener('keydown', keydown);
    return () => {
      window.removeEventListener('blur', blur);
      window.removeEventListener('focus', focus);
      window.removeEventListener('compositionstart', start);
      window.removeEventListener('compositionend', end);
      window.removeEventListener('keydown', keydown);
    };
  });

  return (
    <>
      <EvidenceStage pages={card.pages} load={loadPage} allowZoom={options.length < 4}
        proposed={card.domain === 'extract_figure' ? card.proposed : undefined} />
      <section className="vn-judgment" aria-busy={busy} aria-label="核对作答">
        <div className="vn-progress">
          <span>{card.deferred ? '已暂挂' : '核对进度'}</span>
          <progress max={total} value={index} />
          <span>{index} / {total}</span>
        </div>
        {message && <p className="vn-alert" role="alert">{message}</p>}
        <div className="vn-focus">
          <p className="vn-caption">{card.subject}</p>
          <h1>{card.question}</h1>
          {card.detail && <div className="vn-standard"><span>评分依据</span><MathText text={card.detail} /></div>}
          <fieldset disabled={busy || disabled} className="vn-actions">
            {yesNo && <>
              <button type="button" className="vn-primary" onClick={e => e.detail < 2 && void choose(affirmative.key)}>
                <Check size={19} /> 是 <kbd>Enter</kbd>
              </button>
              <button type="button" onClick={e => {
                if (e.detail > 1) return;
                if (other.length) setExpanded(true);
                else if (defer) void choose(defer.key);
              }} disabled={!other.length && !defer}>
                <X size={18} /> {other.length ? '不是' : '不是，暂挂'}
              </button>
              {defer && other.length > 0 && (
                <button type="button" className="vn-quiet" onClick={e => e.detail < 2 && void choose(defer.key)}>
                  <Pause size={15} />暂挂
                </button>
              )}
            </>}
            {options.map((item, i) => (
              <button key={item.key} type="button" className={item.key === card.affirmative || item.key === 'resume' ? 'vn-primary' : ''}
                onClick={e => e.detail < 2 && void choose(item.key)}>
                <kbd>{i + 1}</kbd>{item.label}
              </button>
            ))}
          </fieldset>
          {error && <p className="vn-alert" role="alert">{error}</p>}
          {busy && !error && <p role="status">正在保存…</p>}
        </div>
      </section>
    </>
  );
}
