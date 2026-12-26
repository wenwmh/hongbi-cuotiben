import { paperOrder } from '../api/paperOrder';
import { useCallback, useEffect, useRef, useState } from 'react';
import { onSessionEpochBump } from '@/lib/sessionChanges';
import { requestId, VersionConflict, type AssessmentClient } from '../api/client';
import type { Payload, Workspace } from '../api/assessment';
import type { AssessmentChoice, Decision } from '../components/decisions';

export type View = 'review' | 'report' | 'returns';
type Action = 'participants' | 'submissions' | 'collection' | 'undo' | 'visibility' | 'withdraw' | 'return' | 'grades';

export function nextGrade(data: Workspace) {
  const leaves = paperOrder(data);
  for (const person of data.participants) {
    if (person.state !== 'grading' || !person.attempt_id || !person.run_id || person.exemption) continue;
    const results = new Map(person.results.map(result => [result.scoring_leaf_id, result]));
    for (const leaf of leaves) {
      const result = results.get(leaf.scoring_leaf_id);
      if (!result || ['ungraded', 'missing', 'unreadable'].includes(result.outcome)) {
        return { person, leaf, version: result?.version ?? 0 };
      }
    }
  }
}

export function useAssessment(client: AssessmentClient) {
  const [data, setData] = useState<Workspace>();
  const [view, setView] = useState<View>('review');
  const [total, setTotal] = useState(0);
  const [undo, setUndo] = useState<Payload<'undo'>>();
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const reading = useRef<AbortController | null>(null);
  const locked = useRef(false);
  const retry = useRef<{ signature: string; key: string } | null>(null);

  const refresh = useCallback(async (reason: 'open' | 'decide' | 'update' | 'undo' | 'conflict' | 'cardConflict') => {
    reading.current?.abort();
    const controller = new AbortController();
    reading.current = controller;
    try {
      const next = await client.workspace(controller.signal);
      if (controller.signal.aborted) return;
      setData(next);
      setFailed(false);
      const count = next.cards.length;
      setTotal(last => reason === 'open' ? count : Math.max(count, last));
      if (reason === 'open' || reason === 'decide' || reason === 'undo' || reason === 'cardConflict') {
        const collecting = next.delivery_mode === 'teacher_upload' &&
          (next.collection_state === 'open' || next.collection_state === 'reopened');
        if (count || nextGrade(next)) setView('review');
        else setView(collecting ? 'returns' : 'report');
      }
      if (reason === 'conflict' || reason === 'cardConflict') {
        setUndo(undefined);
        if (reason === 'conflict' || !count) setNotice('内容已更新，请重新核对。');
      }
    } catch {
      if (controller.signal.aborted) return;
      setFailed(true);
      setData(undefined);
    }
  }, [client]);

  useEffect(() => {
    void refresh('open');
    const unsubscribe = onSessionEpochBump(() => {
      reading.current?.abort();
      setData(undefined);
      retry.current = null;
      setUndo(undefined);
      setFailed(true);
    });
    return () => {
      reading.current?.abort();
      unsubscribe();
    };
  }, [refresh]);

  async function decide({ request_id, ...input }: Decision<AssessmentChoice>) {
    if (locked.current || !data) throw new VersionConflict();
    const card = data.cards.find(c => c.card_id === input.card_id && c.expected_version === input.expected_version);
    if (!card || !card.options.includes(input.option_key)) throw new VersionConflict();
    const person = data.participants.find(p => p.participant_id === card.participant_id);
    locked.current = true;
    setBusy(true);
    setNotice('');
    try {
      const receipt = await client.command('decisions', input, request_id);
      if (card.kind === 'score' && card.scoring_leaf_id && person?.attempt_id && person.run_id &&
          receipt.state === 'resolved' && receipt.version === card.expected_version + 1) {
        setUndo({
          attempt_id: person.attempt_id, run_id: person.run_id, scoring_leaf_id: card.scoring_leaf_id,
          expected_version: receipt.version, reason: '撤销上次判分',
        });
      } else {
        setUndo(undefined);
      }
      await refresh('decide');
    } finally {
      locked.current = false;
      setBusy(false);
    }
  }

  async function change<K extends Action>(name: K, payload: Payload<K>) {
    if (locked.current) return;
    locked.current = true;
    setBusy(true);
    setNotice('');
    const signature = JSON.stringify([name, payload]);
    if (retry.current?.signature !== signature) retry.current = { signature, key: requestId() };
    try {
      const receipt = await client.command(name, payload, retry.current.key);
      retry.current = null;
      if (name === 'undo') setUndo(undefined);
      if (name === 'grades' && 'scoring_leaf_id' in payload) {
        setUndo(receipt.version && receipt.version > 1 ? {
          attempt_id: payload.attempt_id, run_id: payload.run_id, scoring_leaf_id: payload.scoring_leaf_id,
          expected_version: receipt.version, reason: '撤销上次判分',
        } : undefined);
      }
      await refresh(name === 'undo' ? 'undo' : name === 'grades' || name === 'collection' ? 'decide' : 'update');
      if (name === 'undo') setNotice('已撤销上次判分。');
    } catch (error) {
      if (error instanceof VersionConflict) {
        retry.current = null;
        await refresh('conflict');
      } else {
        setNotice('操作未确认，请重试。');
      }
    } finally {
      setBusy(false);
      locked.current = false;
    }
  }

  return { data, total, failed, view, setView, busy, notice, undo, decide, change, refresh };
}

export type Change = ReturnType<typeof useAssessment>['change'];
