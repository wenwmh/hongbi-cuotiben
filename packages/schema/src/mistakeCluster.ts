import { normalizeQuestionNo } from './questionNo.js';

export function normalizeStemFingerprint(stemLatex: string): string {
  return stemLatex
    .replace(/\$/g, '')
    .replace(/\\(?:left|right|displaystyle|textstyle)\b/g, '')
    .replace(/[\s\u3000，。、；：！？,.;:!?（）()【】[\]{}“”"'`~·\-—_]+/g, '')
    .toLowerCase();
}

export function mistakeClusterKey(m: {
  id: string;
  paperQuestionId: string | null;
  stemLatex: string;
  source?: { batchId: string | null; questionNo: string } | null;
}): string {
  if (m.paperQuestionId) {
    return `pq:${m.paperQuestionId}`;
  }
  if (m.source?.batchId && m.source?.questionNo) {
    const normNo = normalizeQuestionNo(m.source.questionNo);
    if (normNo) return `bq:${m.source.batchId}:${normNo}`;
  }
  const fp = normalizeStemFingerprint(m.stemLatex);
  if (fp.length >= 8) {
    return `stem:${fp.slice(0, 120)}`;
  }
  return `id:${m.id}`;
}

export interface MistakeOverview {
  total: number;
  highFrequency: number;
  students: Array<{ value: string; label: string }>;
}
