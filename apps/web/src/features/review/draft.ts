import { adjustedPatch, candidates, points, primary, validScore, type Decision, type ReviewResult } from './decision';

export type Draft = {
  mode: 'simple' | 'alternatives' | 'manual' | 'adjust';
  values: string[];
  score: string;
  comment: string;
  page: number;
  zoom: number;
  reference: boolean;
  lens: boolean;
};

export function initialDraft(item: ReviewResult, page: number): Draft {
  return {
    mode: 'simple', values: points(item).map((point) => point.score?.toString() ?? ''),
    score: item.score?.toString() ?? '', comment: '', page, zoom: 100, reference: false, lens: false,
  };
}

export type Change = Partial<Draft> | { index: number; value: string };
export function draftReducer(draft: Draft, change: Change): Draft {
  if ('index' in change) {
    const values = draft.values.slice();
    values[change.index] = change.value;
    if (draft.mode !== 'manual') return { ...draft, values };
    const complete = values.every((value) => value.trim() && Number.isFinite(Number(value)));
    const cents = values.reduce((sum, value) => sum + Math.round(Number(value) * 100), 0);
    return { ...draft, values, score: complete ? String(cents / 100) : '' };
  }
  if (change.page != null) return { ...draft, ...change, zoom: 100, lens: false };
  return { ...draft, ...change };
}

export interface ReviewAction {
  key: string;
  label: string;
  decision?: Decision;
  mode?: Draft['mode'];
}

export function visibleActions(item: ReviewResult, draft: Draft, enabled: boolean): ReviewAction[] {
  if (!enabled) return [];
  const options = candidates(item);
  switch (draft.mode) {
    case 'simple': {
      const decision = primary(item);
      const result: ReviewAction[] = [];
      if (decision) result.push({ key: 'y', label: `确认 ${item.score} 分`, decision });
      if (options.length) result.push({ key: 'n', label: decision ? '不是，查看其他判法' : '查看可用判法', mode: 'alternatives' });
      return result;
    }
    case 'alternatives':
      return options.map((option, index) => ({
        key: String(index + 1), label: option.label + ' · ' + option.score + ' 分', decision: option.decision,
      }));
    case 'manual': {
      const score = Number(draft.score);
      if (!item.maxScore || !draft.score.trim() || !validScore(score, item.maxScore)) return [];
      if (item.partResults?.length) {
        const patch = adjustedPatch(item, draft.values, false);
        if (!patch || patch.score !== score) return [];
        return [{ key: '', label: '提交手动判分', decision: {
          patch: { ...patch, comment: draft.comment.trim() || undefined },
        } }];
      }
      return [{ key: '', label: '提交手动判分', decision: { patch: { score, comment: draft.comment.trim() || undefined } } }];
    }
    case 'adjust': {
      const patch = adjustedPatch(item, draft.values);
      return patch ? [{ key: '', label: '按调整分提交 · ' + patch.score + ' 分',
        decision: { patch: { ...patch, comment: draft.comment.trim() || undefined } } }] : [];
    }
  }
}
