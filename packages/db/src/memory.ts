import { embedding, entities } from '@hongbi/schema';
import type { Entities, EntityInput } from '@hongbi/schema';
import { Conflict } from './repositories.js';
import type {
  Entity,
  Filter,
  MistakeSourceRecord,
  PaperPositions,
  PaperListSummary,
  BatchFeedSummary,
  Repositories,
  SearchFilter,
  QuestionKeywordPage,
  SearchTable,
} from './repositories.js';
type Row = Entities[Entity];
const field = (v: Row, k: string) => (v as Record<string, unknown>)[k];
const references: Record<string, Entity> = {
  ownerId: 'users',
  userId: 'users',
  studentId: 'users',
  paperId: 'papers',
  questionId: 'questions',
  paperItemId: 'paperItems',
  variantOfId: 'questions',
  paperQuestionId: 'paperQuestions',
  questionResultId: 'questionResults',
  submissionId: 'submissions',
  batchId: 'batches',
  assignmentId: 'assignments',
  classId: 'classes',
  providerId: 'providers',
  documentPageId: 'documentPages',
};
const unique: Partial<Record<Entity, string[][]>> = {
  users: [['username']],
  batches: [['ownerId', 'requestId']],
  submissions: [['batchId', 'requestId']],
  classes: [['code']],
  memberships: [['classId', 'studentId']],
  paperItems: [['paperId', 'no']],
  paperQuestions: [['paperId', 'no']],
  questionResults: [['submissionId', 'questionNo']],
  assignments: [['batchId']],
  assignmentSubmissions: [['assignmentId', 'studentId'], ['submissionId']],
  mistakes: [['ownerId', 'questionResultId']],
  documentPages: [['ownerType', 'ownerId', 'pageSetId', 'pageIndex']],
};
export class MemoryRepositories implements Repositories {
  private data = new Map<Entity, Map<string, Row>>();
  private pending: Promise<unknown> = Promise.resolve();
  private inTransaction = false;
  async transaction<T>(fn: (db: Repositories) => Promise<T>): Promise<T> {
    if (this.inTransaction) return fn(this);
    const operation = this.pending.then(async () => {
      const tx = new MemoryRepositories();
      tx.data = structuredClone(this.data);
      tx.inTransaction = true;
      const result = await fn(tx);
      this.data = tx.data;
      return result;
    });
    this.pending = operation.catch(() => {});
    return operation;
  }
  async get<K extends Entity>(k: K, id: string) {
    return structuredClone(this.data.get(k)?.get(id)) as Entities[K] | undefined;
  }
  lock<K extends Entity>(k: K, id: string) {
    return this.get(k, id);
  }
  async lockQuestionFingerprint(_ownerId: string, _fingerprint: string) {
    // The transaction queue already serializes all writes before taking the snapshot.
    if (!this.inTransaction) throw new Error('Question fingerprint lock requires a transaction');
  }
  async list<K extends Entity>(k: K, filter: Filter<K> = {}) {
    const rows = [...(this.data.get(k)?.values() ?? [])].filter((v) =>
      Object.entries(filter).every(([key, x]) => x === undefined || field(v, key) === x),
    );
    return structuredClone(rows) as Entities[K][];
  }
  async exists<K extends Entity>(k: K, filter: Filter<K> = {}) {
    const entries = Object.entries(filter);
    for (const row of this.data.get(k)?.values() ?? []) {
      if (entries.every(([key, value]) => value === undefined || field(row, key) === value)) return true;
    }
    return false;
  }
  async lockPaperReferencedQuestions(paperId: string, positionId?: string): Promise<Entities['questions'][]> {
    const ids = new Set<string>();
    for (const table of ['paperItems', 'paperQuestions'] as const) {
      for (const row of this.data.get(table)?.values() ?? []) {
        const rec = row as Entities[typeof table];
        if (rec.paperId !== paperId || (positionId && rec.id !== positionId)) continue;
        if (rec.questionId) ids.add(rec.questionId);
      }
    }
    const out: Entities['questions'][] = [];
    for (const qid of [...ids].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))) {
      const q = await this.lock('questions', qid);
      if (q) out.push(q);
    }
    return out;
  }
  async lockPaperPositions(paperId: string, positionId?: string): Promise<PaperPositions> {
    const items: PaperPositions['items'] = [];
    const mirrors: PaperPositions['mirrors'] = [];
    for (const row of this.data.get('paperItems')?.values() ?? []) {
      const item = row as Entities['paperItems'];
      if (item.paperId !== paperId || (positionId && item.id !== positionId)) continue;
      items.push({ id: item.id, questionId: item.questionId });
    }
    for (const row of this.data.get('paperQuestions')?.values() ?? []) {
      const mirror = row as Entities['paperQuestions'];
      if (mirror.paperId !== paperId || (positionId && mirror.id !== positionId)) continue;
      mirrors.push({ id: mirror.id, questionId: mirror.questionId, figureImageKey: mirror.figureImageKey });
    }
    items.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    mirrors.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    return { items, mirrors };
  }
  async paperPositionHistory({ items, mirrors }: PaperPositions) {
    const itemIds = new Set(items.map((item) => item.id));
    const mirrorIds = new Set(mirrors.map((mirror) => mirror.id));
    let results = false;
    let mistakes = false;
    for (const row of this.data.get('questionResults')?.values() ?? []) {
      const { paperItemId, paperQuestionId } = row as Entities['questionResults'];
      if ((paperItemId && itemIds.has(paperItemId)) || (paperQuestionId && mirrorIds.has(paperQuestionId))) {
        results = true;
        break;
      }
    }
    for (const row of this.data.get('mistakes')?.values() ?? []) {
      const { paperQuestionId } = row as Entities['mistakes'];
      if (paperQuestionId && mirrorIds.has(paperQuestionId)) {
        mistakes = true;
        break;
      }
    }
    return { results, mistakes };
  }
  async questionUsageCounts(questionIds: readonly string[]) {
    const targets = new Set(questionIds);
    const counts = new Map<string, number>();
    for (const table of ['paperItems', 'paperQuestions'] as const) {
      for (const row of this.data.get(table)?.values() ?? []) {
        const { id, paperId, questionId } = row as Entities[typeof table];
        if (!questionId || !targets.has(questionId)) continue;
        if (table === 'paperQuestions') {
          const item = this.data.get('paperItems')?.get(id) as Entities['paperItems'] | undefined;
          if (item?.paperId === paperId && item.questionId === questionId) continue;
        }
        counts.set(questionId, (counts.get(questionId) ?? 0) + 1);
      }
    }
    return counts;
  }
  async put<K extends Entity>(k: K, input: EntityInput<K>): Promise<Entities[K]> {
    if (!this.inTransaction) return this.transaction((tx) => tx.put(k, input));
    const v = entities[k].parse(input) as Entities[K];
    for (const [key, target] of Object.entries(references)) {
      // documentPages.ownerId is polymorphic ('paper' | 'submission'), not a users FK.
      if (k === 'documentPages' && key === 'ownerId') continue;
      const foreign = field(v, key);
      if (typeof foreign === 'string' && !this.data.get(target)?.has(foreign))
        throw new Conflict('关联记录不存在');
    }
    const rows = this.data.get(k) ?? new Map<string, Row>();
    for (const keys of unique[k] ?? [])
      if (
        [...rows.values()].some(
          (r) =>
            r.id !== v.id && keys.every((key) => field(v, key) != null && field(v, key) === field(r, key)),
        )
      )
        throw new Conflict('记录重复');
    rows.set(v.id, v);
    this.data.set(k, rows);
    return structuredClone(v);
  }
  async insertUserIfAbsent(v: EntityInput<'users'>) {
    return this.transaction(async (tx) => {
      if ((await tx.get('users', v.id)) || (await tx.list('users', { username: v.username })).length)
        return false;
      await tx.put('users', v);
      return true;
    });
  }
  async remove(k: Entity, id: string): Promise<void> {
    if (!this.inTransaction) return this.transaction((tx) => tx.remove(k, id));
    if (!this.data.get(k)?.has(id)) return;
    if (k === 'questions') {
      const items = this.data.get('paperItems');
      if (items && [...items.values()].some((row) => field(row, 'questionId') === id)) {
        throw new Conflict('该题目已被试卷引用，无法直接删除');
      }
    }
    this.data.get(k)?.delete(id);
    const entries = [...this.data.entries()].sort(([a], [b]) => {
      const rank = (t: Entity) => (t === 'paperItems' ? 0 : t === 'papers' ? 1 : t === 'questions' ? 3 : 2);
      return rank(a) - rank(b);
    });
    for (const [table, rows] of entries)
      for (const row of [...rows.values()])
        for (const [key, target] of Object.entries(references)) {
          if (table === 'documentPages' && key === 'ownerId') continue;
          if (k !== target || field(row, key) !== id) continue;
          const nullable =
            ['questionResultId', 'paperQuestionId', 'paperItemId', 'providerId', 'variantOfId'].includes(key) ||
            (key === 'questionId' && table !== 'paperItems') ||
            (table === 'batches' && ['classId', 'paperId'].includes(key)) ||
            (table === 'submissions' && key === 'studentId') ||
            (table === 'assignmentSubmissions' && key === 'submissionId');
          if (nullable) {
            const live = rows.get(row.id);
            if (live) rows.set(row.id, { ...live, [key]: null });
          } else {
            await this.remove(table, row.id);
          }
        }
  }
  async batchSummaries(ownerId?: string) {
    const subs = await this.list('submissions');
    const counts = new Map<
      string,
      { total: number; done: number; failed: number; running: number; needsReview: number }
    >();
    const zero = () => ({ total: 0, done: 0, failed: 0, running: 0, needsReview: 0 });
    for (const s of subs) {
      const c = counts.get(s.batchId) ?? zero();
      c.total++;
      c[s.status === 'grading' || s.status === 'queued' ? 'running' : s.status]++;
      c.needsReview += Number(s.needsReviewCount > 0);
      counts.set(s.batchId, c);
    }
    return (await this.list('batches', { ownerId }))
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .map((b) => ({ ...b, counts: counts.get(b.id) ?? zero() }));
  }
  async paperListSummaries(ownerId?: string, sourceKind?: 'library' | 'draft' | 'all'): Promise<PaperListSummary[]> {
    return (await this.list('papers', ownerId ? { ownerId } : {}))
      .filter((paper) => (!sourceKind || sourceKind === 'all' || paper.sourceKind === sourceKind) &&
        (sourceKind === 'all' || !(paper.sourceKind === 'draft' && paper.sourceFiles.length === 0)))
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .map((paper) => ({ id: paper.id, ownerId: paper.ownerId, title: paper.title, subject: paper.subject,
        sourceKind: paper.sourceKind, status: paper.status, pageCount: paper.pageCount, progressText: paper.progressText,
        error: paper.error, createdAt: paper.createdAt, updatedAt: paper.updatedAt,
        sourceFileCount: paper.sourceFiles.length, answerFileCount: paper.answerFiles.length,
        allSourceFilesWord: paper.sourceFiles.length > 0 && paper.sourceFiles.every((file) => file.mime === 'application/vnd.openxmlformats-officedocument.wordprocessingml.document') }));
  }
  async batchFeedSummaries(ownerId?: string): Promise<BatchFeedSummary[]> {
    const papers = new Map((await this.list('papers')).map((paper) => [paper.id, paper]));
    const summaries = await this.batchSummaries(ownerId);
    return summaries.map((batch) => {
      const paper = batch.paperId ? papers.get(batch.paperId) : undefined;
      const showPaper = Boolean(paper && paper.ownerId === batch.ownerId && !(paper.sourceKind === 'draft' && paper.sourceFiles.length === 0));
      return { id: batch.id, ownerId: batch.ownerId, title: batch.title, classId: batch.classId,
        paperId: showPaper ? batch.paperId : null, paperTitle: showPaper ? paper!.title : null,
        status: batch.counts.running > 0 ? 'running' : batch.counts.failed > 0 && batch.counts.done === 0 ? 'failed' : batch.counts.total > 0 ? 'done' : 'queued',
        published: batch.published, createdAt: batch.createdAt, counts: batch.counts };
    });
  }
  async mistakeSourcesByResultIds(
    resultIds: string[],
    ownerId?: string,
  ): Promise<Map<string, MistakeSourceRecord>> {
    const uniqueIds = [...new Set(resultIds.filter(Boolean))];
    const out = new Map<string, MistakeSourceRecord>();
    if (uniqueIds.length === 0) return out;
    const results = this.data.get('questionResults');
    const submissions = this.data.get('submissions');
    const batches = this.data.get('batches');
    const classes = this.data.get('classes');
    if (!results || !submissions || !batches) return out;
    for (const rid of uniqueIds) {
      const r = results.get(rid) as Entities['questionResults'] | undefined;
      if (!r) continue;
      const s = submissions.get(r.submissionId) as Entities['submissions'] | undefined;
      if (!s) continue;
      const b = batches.get(s.batchId) as Entities['batches'] | undefined;
      if (!b) continue;
      if (ownerId && b.ownerId !== ownerId) continue;
      const cls = b.classId ? (classes?.get(b.classId) as Entities['classes'] | undefined) : undefined;
      const page = typeof r.page === 'number' && Number.isInteger(r.page) && r.page >= 1 ? r.page : null;
      out.set(r.id, {
        questionResultId: r.id,
        ownerId: b.ownerId,
        batchId: b.id,
        batchTitle: b.title,
        submissionId: s.id,
        submissionLabel: s.label,
        questionNo: r.questionNo,
        page,
        ...(b.classId ? { classId: b.classId, className: cls?.name ?? '' } : {}),
        ...(s.studentId ? { studentId: s.studentId } : {}),
      });
    }
    return out;
  }
  private async candidates<K extends SearchTable>(k: K, f: SearchFilter) {
    const needsSourceFilter = k === 'mistakes' && Boolean(f.classId || f.studentId);
    const results = needsSourceFilter ? this.data.get('questionResults') : undefined;
    const submissions = needsSourceFilter ? this.data.get('submissions') : undefined;
    const batches = needsSourceFilter ? this.data.get('batches') : undefined;
    let paperQuestionIdsForPaper: Set<string> | undefined;
    if (k === 'questions' && f.paperId) {
      paperQuestionIdsForPaper = new Set<string>();
      for (const pi of this.data.get('paperItems')?.values() ?? []) {
        if (field(pi, 'paperId') === f.paperId && typeof field(pi, 'questionId') === 'string') {
          paperQuestionIdsForPaper.add(field(pi, 'questionId') as string);
        }
      }
    }
    return (await this.list(k)).filter((r) => {
      if (r.ownerId !== f.ownerId) return false;
      if (f.paperId) {
        if (k === 'questions') {
          if (!paperQuestionIdsForPaper?.has(r.id)) return false;
        } else if (!('paperId' in r && r.paperId === f.paperId)) {
          return false;
        }
      }
      if (f.topicId && !('topicIds' in r && r.topicIds.includes(f.topicId))) return false;
      if (f.favorite !== undefined && !('favorite' in r && r.favorite === f.favorite)) return false;
      if (f.mastered !== undefined && !('mastered' in r && r.mastered === f.mastered)) return false;
      if (k === 'questions') {
        if (f.poolStatus) {
          if (!('poolStatus' in r && r.poolStatus === f.poolStatus)) return false;
        } else if (!f.includeIncomplete && 'poolStatus' in r && r.poolStatus === 'incomplete') {
          return false;
        }
        if (f.subject && !('subject' in r && r.subject === f.subject)) return false;
        if (f.kind && !('kind' in r && r.kind === f.kind)) return false;
      }
      if (needsSourceFilter) {
        const qrid = 'questionResultId' in r ? r.questionResultId : null;
        if (!qrid || !results || !submissions || !batches) return false;
        const qr = results.get(qrid) as Entities['questionResults'] | undefined;
        if (!qr) return false;
        const sub = submissions.get(qr.submissionId) as Entities['submissions'] | undefined;
        if (!sub) return false;
        const batch = batches.get(sub.batchId) as Entities['batches'] | undefined;
        if (!batch || batch.ownerId !== f.ownerId) return false;
        if (f.classId && batch.classId !== f.classId) return false;
        if (f.studentId && sub.studentId !== f.studentId) return false;
      }
      return true;
    });
  }
  async nearest<K extends SearchTable>(k: K, f: SearchFilter, v: number[], limit: number) {
    return (await this.nearestScored(k, f, v, limit)).map((x) => x.row);
  }
  async nearestScored<K extends SearchTable>(
    k: K,
    f: SearchFilter,
    v: number[],
    limit: number,
  ): Promise<Array<{ row: Entities[K]; similarity: number }>> {
    embedding.parse(v);
    const norm = Math.hypot(...v);
    return (await this.candidates(k, f))
      .flatMap((row) => {
        if (!row.embedding || (f.embeddingSpace && row.embeddingSpace !== f.embeddingSpace)) return [];
        const denom = norm * Math.hypot(...row.embedding);
        const rawSim = denom > 0 ? row.embedding.reduce((sum, x, i) => sum + x * v[i], 0) / denom : 0;
        const similarity = Number.isFinite(rawSim) ? Math.min(1, Math.max(-1, rawSim)) : 0;
        return [{ row: { ...row, embedding: null } as Entities[K], similarity }];
      })
      .sort((a, b) => b.similarity - a.similarity || a.row.id.localeCompare(b.row.id))
      .slice(0, limit);
  }
  async keyword<K extends SearchTable>(k: K, f: SearchFilter, q: string, limit: number) {
    const cleaned = q.toLowerCase().trim();
    const tokens = [...new Set(cleaned.split(/\s+/))].filter(Boolean).slice(0, 24);
    const cjkBigrams = [
      ...new Set(
        (cleaned.match(/[\u4e00-\u9fff]{2,}/g) ?? []).flatMap((seg) => {
          const out: string[] = [];
          for (let i = 0; i < seg.length - 1 && out.length < 16; i++) out.push(seg.slice(i, i + 2));
          return out;
        }),
      ),
    ].slice(0, 16);
    const terms = [...new Set([...tokens, ...cjkBigrams])];
    return (await this.candidates(k, f))
      .map((row) => {
        const text = (row.normalizedText + ('title' in row ? ' ' + row.title : '')).toLowerCase();
        const exactBonus = cleaned && text.includes(cleaned) ? 3 : 0;
        const termHits = terms.filter((t) => text.includes(t)).length;
        return { row: { ...row, embedding: null } as Entities[K], rank: exactBonus + termHits };
      })
      .filter((x) => x.rank > 0)
      .sort((a, b) => b.rank - a.rank || a.row.id.localeCompare(b.row.id))
      .slice(0, limit)
      .map((x) => x.row);
  }
  async keywordScored<K extends SearchTable>(
    k: K,
    f: SearchFilter,
    q: string,
    limit: number,
  ): Promise<Array<{ row: Entities[K]; score: number }>> {
    return (await this.rankKeywords(k, f, q)).slice(0, limit);
  }
  async questionKeywordPage(f: SearchFilter, text: string, { offset, limit, excludeIds }: QuestionKeywordPage) {
    const excluded = new Set(excludeIds);
    const rows = (await this.rankKeywords('questions', f, text)).filter(({ row }) => !excluded.has(row.id));
    return { items: rows.slice(offset, offset + limit), total: rows.length };
  }
  private async rankKeywords<K extends SearchTable>(k: K, f: SearchFilter, q: string) {
    const cleaned = q.toLowerCase().trim().slice(0, 400);
    if (!cleaned) return [];
    const tokens = [...new Set(cleaned.split(/\s+/))].filter(Boolean).slice(0, 24);
    const cjkBigrams = [
      ...new Set(
        (cleaned.match(/[\u4e00-\u9fff]{2,}/g) ?? []).flatMap((seg) => {
          const out: string[] = [];
          for (let i = 0; i < seg.length - 1 && out.length < 16; i++) out.push(seg.slice(i, i + 2));
          return out;
        }),
      ),
    ].slice(0, 16);
    const terms = [...new Set([...tokens, ...cjkBigrams])].slice(0, 28);
    const trigrams = (s: string) => {
      const padded = `  ${s.replace(/\s+/g, ' ').trim()} `;
      const set = new Set<string>();
      for (let i = 0; i <= padded.length - 3; i++) set.add(padded.slice(i, i + 3));
      return set;
    };
    const qTrgm = trigrams(cleaned);
    return (await this.candidates(k, f))
      .map((row) => {
        const text = (row.normalizedText + ('title' in row ? ' ' + row.title : '')).toLowerCase();
        const exactHit = text.includes(cleaned) ? 1 : 0;
        const termHits = terms.filter((t) => text.includes(t)).length;
        const termRatio = terms.length > 0 ? termHits / terms.length : 0;
        let trgmSim = 0;
        if (qTrgm.size > 0 && text.trim()) {
          const tSet = trigrams(text.slice(0, 1000));
          let inter = 0;
          for (const g of qTrgm) if (tSet.has(g)) inter++;
          const union = qTrgm.size + tSet.size - inter;
          trgmSim = union > 0 ? inter / union : 0;
        }
        const matched = exactHit > 0 || termHits > 0 || trgmSim >= 0.3;
        const score = matched ? Math.min(1, Math.max(0, exactHit * 0.45 + termRatio * 0.5 + trgmSim * 0.35)) : 0;
        return { row: { ...row, embedding: null } as Entities[K], score };
      })
      .filter((x) => x.score > 0)
      .sort((a, b) => b.score - a.score || a.row.id.localeCompare(b.row.id));
  }
}
