import type {
  AssignmentSummaryView,
  Entities,
  EntityInput,
  StudentAssignmentListItem,
  StudentClassView,
  StudentMistakeView,
  batchSummary,
  z,
} from '@hongbi/schema';
import type {
  AdminOverviewDbStats,
  AdminUserAiUsage,
  AdminUserDbStats,
} from './admin-stats.js';
export type { AdminOverviewDbStats, AdminUserAiUsage, AdminUserDbStats };
export type Entity = keyof Entities;
export type Filter<K extends Entity> = Partial<Entities[K]>;
export type SearchTable = 'questions' | 'paperQuestions' | 'mistakes';
export interface QuestionKeywordPage {
  offset: number;
  limit: number;
  excludeIds?: string[];
}
export interface SearchFilter {
  ownerId: string;
  paperId?: string;
  topicId?: string;
  classId?: string;
  studentId?: string;
  favorite?: boolean;
  mastered?: boolean;
  embeddingSpace?: string;
  poolStatus?: 'verified' | 'candidate' | 'incomplete';
  includeIncomplete?: boolean;
  subject?: string;
  kind?: 'choice' | 'boolean' | 'fill' | 'written';
}
export type Summary = z.infer<typeof batchSummary>;
export interface PaperPositions {
  items: Pick<Entities['paperItems'], 'id' | 'questionId'>[];
  mirrors: Pick<Entities['paperQuestions'], 'id' | 'questionId' | 'figureImageKey'>[];
}
export interface PaperListSummary {
  id: string;
  ownerId: string;
  title: string;
  subject: string;
  sourceKind: 'library' | 'draft';
  status: 'queued' | 'extracting' | 'done' | 'failed';
  pageCount: number;
  progressText: string;
  error: string | null;
  createdAt: string;
  updatedAt: string;
  sourceFileCount: number;
  answerFileCount: number;
  allSourceFilesWord: boolean;
}
export interface BatchFeedSummary {
  id: string;
  ownerId: string;
  title: string;
  classId: string | null;
  paperId: string | null;
  paperTitle: string | null;
  status: string;
  published: boolean;
  createdAt: string;
  counts: Summary['counts'];
}
export interface MistakeSourceRecord {
  questionResultId: string;
  ownerId: string;
  batchId: string;
  batchTitle: string;
  submissionId: string;
  submissionLabel: string;
  questionNo: string;
  page: number | null;
  classId?: string | null;
  className?: string;
  studentId?: string | null;
}
export interface StudentMistakeQueryFilter {
  studentId: string;
  favorite?: boolean;
  corrected?: boolean;
  ids?: readonly string[];
  mistakeId?: string;
  questionResultId?: string;
}
export interface Repositories {
  mistakeOverview?(ownerId: string, classId?: string): Promise<MistakeOverviewData>;
  studentClasses?(studentId: string): Promise<StudentClassView[]>;
  studentAssignments?(studentId: string): Promise<StudentAssignmentListItem[]>;
  studentMistakes?(filter: StudentMistakeQueryFilter): Promise<StudentMistakeView[]>;
  browseMistakes?(filter: MistakeBrowseFilter): Promise<Entities['mistakes'][]>;
  assignmentSummaries?(filter: Pick<Filter<'assignments'>, 'ownerId' | 'classId' | 'batchId'>): Promise<AssignmentSummaryView[]>;
  adminOverviewStats?(): Promise<AdminOverviewDbStats>;
  adminUserStats?(): Promise<Map<string, AdminUserDbStats>>;
  get<K extends Entity>(table: K, id: string): Promise<Entities[K] | undefined>;
  lock<K extends Entity>(table: K, id: string): Promise<Entities[K] | undefined>;
  lockQuestionFingerprint(ownerId: string, fingerprint: string): Promise<void>;
  list<K extends Entity>(table: K, filter?: Filter<K>): Promise<Entities[K][]>;
  exists<K extends Entity>(table: K, filter?: Filter<K>): Promise<boolean>;
  lockPaperReferencedQuestions(paperId: string, positionId?: string): Promise<Entities['questions'][]>;
  lockPaperPositions(paperId: string, positionId?: string): Promise<PaperPositions>;
  paperPositionHistory(positions: PaperPositions): Promise<{ results: boolean; mistakes: boolean }>;
  questionUsageCounts(questionIds: readonly string[]): Promise<Map<string, number>>;
  put<K extends Entity>(table: K, value: EntityInput<K>): Promise<Entities[K]>;
  remove(table: Entity, id: string): Promise<void>;
  transaction<T>(fn: (db: Repositories) => Promise<T>): Promise<T>;
  batchSummaries(ownerId?: string): Promise<Summary[]>;
  paperListSummaries(ownerId?: string, sourceKind?: 'library' | 'draft' | 'all'): Promise<PaperListSummary[]>;
  batchFeedSummaries(ownerId?: string): Promise<BatchFeedSummary[]>;
  mistakeSourcesByResultIds(resultIds: string[], ownerId?: string): Promise<Map<string, MistakeSourceRecord>>;
  keyword<K extends SearchTable>(
    table: K,
    filter: SearchFilter,
    text: string,
    limit: number,
  ): Promise<Entities[K][]>;
  nearest<K extends SearchTable>(
    table: K,
    filter: SearchFilter,
    vector: number[],
    limit: number,
  ): Promise<Entities[K][]>;
  keywordScored<K extends SearchTable>(
    table: K,
    filter: SearchFilter,
    text: string,
    limit: number,
  ): Promise<Array<{ row: Entities[K]; score: number }>>;
  questionKeywordPage(
    filter: SearchFilter,
    text: string,
    page: QuestionKeywordPage,
  ): Promise<{ items: Array<{ row: Entities['questions']; score: number }>; total: number }>;
  nearestScored<K extends SearchTable>(
    table: K,
    filter: SearchFilter,
    vector: number[],
    limit: number,
  ): Promise<Array<{ row: Entities[K]; similarity: number }>>;
  insertUserIfAbsent(value: EntityInput<'users'>): Promise<boolean>;
}
export class Conflict extends Error {}
export interface MistakeOverviewData {
  total: number;
  highFrequency: number;
  students: Array<{ value: string; label: string }>;
  unbound: Array<{
    id: string;
    paperQuestionId?: string | null;
    stemLatex: string;
    source: Pick<MistakeSourceRecord, 'batchId' | 'questionNo' | 'submissionId' | 'studentId'> | null;
  }>;
}
export interface MistakeBrowseFilter {
  ownerId: string;
  favorite?: boolean;
  mastered?: boolean;
  topicId?: string;
  classId?: string;
  studentId?: string;
  corrected?: boolean;
}
