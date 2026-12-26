import { api } from '@/lib/api';

export type OptionFigureUrlResolver = (
  optionKey: string,
  figureImageKey: string,
  partId?: string,
) => string | null;

const PAPER_FIGURE_URL_RE = /\/api\/papers\/([^/?#]+)\/questions\/([^/?#]+)\/figure(?:\?|$)/;
const POOL_FIGURE_URL_RE = /\/api\/questions\/([^/?#]+)\/figure(?:\?|$)/;
const POOL_KEY_RE = /^questions\/([^/]+)\/figures\//;
const PAPER_Q_KEY_RE = /^papers\/([^/]+)\/questions\/([^/]+)\/figures\//;

export function resolveOptionFigureUrl(params: {
  optionKey: string;
  figureImageKey?: string | null;
  partId?: string;
  questionId?: string | null;
  paperId?: string | null;
  paperQuestionId?: string | null;
  figureImageUrl?: string | null;
  optionFigureUrlResolver?: OptionFigureUrlResolver;
}): string | null {
  const key = params.figureImageKey?.trim();
  if (!key) return null;
  const optKey = params.optionKey.trim().toUpperCase();
  if (!optKey) return null;
  if (params.optionFigureUrlResolver) {
    return params.optionFigureUrlResolver(optKey, key, params.partId);
  }
  if (params.paperId && params.paperQuestionId) {
    return api.paperQuestionOptionFigureUrl(
      params.paperId,
      params.paperQuestionId,
      optKey,
      key,
      params.partId,
    );
  }
  if (params.questionId) {
    return api.poolQuestionOptionFigureUrl(params.questionId, optKey, key, params.partId);
  }
  if (params.figureImageUrl) {
    const paperMatch = params.figureImageUrl.match(PAPER_FIGURE_URL_RE);
    if (paperMatch) {
      return api.paperQuestionOptionFigureUrl(
        decodeURIComponent(paperMatch[1]),
        decodeURIComponent(paperMatch[2]),
        optKey,
        key,
        params.partId,
      );
    }
    const poolMatch = params.figureImageUrl.match(POOL_FIGURE_URL_RE);
    if (poolMatch) {
      return api.poolQuestionOptionFigureUrl(
        decodeURIComponent(poolMatch[1]),
        optKey,
        key,
        params.partId,
      );
    }
  }
  const poolKeyMatch = key.match(POOL_KEY_RE);
  if (poolKeyMatch) {
    return api.poolQuestionOptionFigureUrl(poolKeyMatch[1], optKey, key, params.partId);
  }
  const paperKeyMatch = key.match(PAPER_Q_KEY_RE);
  if (paperKeyMatch) {
    return api.paperQuestionOptionFigureUrl(
      paperKeyMatch[1],
      paperKeyMatch[2],
      optKey,
      key,
      params.partId,
    );
  }
  return null;
}
