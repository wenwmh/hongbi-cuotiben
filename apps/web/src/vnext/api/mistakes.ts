import { z } from 'zod';
import { id, kind, layout, media, option, panel, part, validOwner } from './library';
import { pathSegment, vnextFetchJson } from './vnextHttp';

export const mistakeSourceSchema = z.enum(['homework', 'exit_ticket']);
export const sourceFilterSchema = z.enum(['all', 'homework', 'exit_ticket']);
export const masteryStateSchema = z.enum(['pending', 'practicing', 'mastered']);

export type MistakeSource = z.infer<typeof mistakeSourceSchema>;
export type SourceFilter = z.infer<typeof sourceFilterSchema>;
export type MasteryState = z.infer<typeof masteryStateSchema>;

export const sourceLabel: Record<MistakeSource, string> = {
  homework: '平时作业',
  exit_ticket: '出门考',
};

export const masteryLabel: Record<MasteryState, string> = {
  pending: '待二刷',
  practicing: '巩固中',
  mastered: '已掌握',
};

const forbiddenFigureToken = /(?:^|[\s:_-])(answer|analysis|solution|rubric|teacher_comment|comment|evidence|grading|crop|original_page)(?:$|[\s:_-])|答案|解析|评分|评语|原卷|证据/i;

function isPublicQuestionPanel(p: {
  panel_label?: string;
  svg?: string | null;
  png?: string | null;
  scope: 'stem' | 'part' | 'option';
  part_id?: string | null;
  option_key?: string | null;
  panel_index: number;
}): boolean {
  if (!validOwner({ ...p, panel_label: p.panel_label ?? '' })) return false;
  if (p.panel_label && forbiddenFigureToken.test(p.panel_label)) return false;
  if (p.svg) {
    const idMatches = p.svg.matchAll(/\bid\s*=\s*["']([^"']+)["']/gi);
    for (const m of idMatches) {
      if (forbiddenFigureToken.test(m[1])) return false;
    }
  }
  return true;
}

const teacherPanelSchema = panel.extend({
  figure_id: z.string().min(1).optional(),
  figure_kind: kind.optional(),
  carrier: z.enum(['svg', 'pending', 'raster']),
  svg_content: z.string().nullish(),
  clean_illustration: z.string().nullish(),
  evidence_unit_id: z.string().optional(),
}).refine(validOwner);

// Strict public question-face panel schema for student views:
// rejects unknown metadata (purpose/usage/role/evidence_page/carrier/figure_kind)
// and rejects any answer/analysis/rubric/comment/evidence tagged SVG.
const studentPanelSchema = panel.extend({
  svg: z.string().nullish(),
  png: z.string().nullish(),
}).strict().refine(isPublicQuestionPanel);

export const academicTermSchema = z.object({
  id,
  name: id,
  is_current: z.boolean().default(false),
});

export const classMistakeItemSchema = z.object({
  question_id: id,
  term_id: id,
  stem: id,
  primary_tag_name: z.string().default('未分类'),
  sources: z.array(mistakeSourceSchema).min(1),
  wrong_student_count: z.int().nonnegative(),
  wrong_count: z.int().nonnegative(),
  pending_review_count: z.int().nonnegative().default(0),
  option_layout: layout.default('auto'),
  option_media_mode: media.default('text_only'),
  parts: z.array(part).default([]),
  options: z.array(option).default([]),
  figures: z.array(teacherPanelSchema).default([]),
});

export const studentMistakeSummarySchema = z.object({
  student_id: id,
  student_name: id,
  total_mistakes: z.int().nonnegative(),
  pending_count: z.int().nonnegative(),
  practicing_count: z.int().nonnegative(),
  mastered_count: z.int().nonnegative(),
});

export const studentTermMistakeSchema = z.object({
  mistake_id: id,
  question_id: id,
  term_id: id,
  stem: id,
  primary_tag_name: z.string().default('未分类'),
  sources: z.array(mistakeSourceSchema).min(1),
  wrong_count: z.int().positive(),
  mastery_state: masteryStateSchema,
  pending_review_count: z.int().nonnegative().default(0),
  last_wrong_at: z.string().default(''),
  option_layout: layout.default('auto'),
  option_media_mode: media.default('text_only'),
  parts: z.array(part).default([]),
  options: z.array(option).default([]),
  figures: z.array(teacherPanelSchema).default([]),
});

export const classMistakeHubSchema = z.object({
  class_name: z.string().default('当前班级'),
  term_id: id.optional(),
  terms: z.array(academicTermSchema).default([]),
  class_mistakes: z.array(classMistakeItemSchema).default([]),
  students: z.array(studentMistakeSummarySchema).default([]),
});

export const studentTermLedgerSchema = z.object({
  student_id: id,
  student_name: id,
  term_id: id,
  mistakes: z.array(studentTermMistakeSchema).default([]),
});

const studentHiddenMistakeSchema = z.object({
  mistake_id: id,
  term_id: id,
  stem: id,
  primary_tag_name: z.string().default('未分类'),
  sources: z.array(mistakeSourceSchema).min(1),
  wrong_count: z.int().positive(),
  mastery_state: masteryStateSchema,
  last_wrong_at: z.string().default(''),
  option_layout: layout.default('auto'),
  option_media_mode: media.default('text_only'),
  parts: z.array(part).default([]),
  options: z.array(option).default([]),
  figures: z.array(studentPanelSchema).default([]),
});

const studentReleasedMistakeSchema = studentHiddenMistakeSchema.extend({
  answer: z.string().nullish(),
  analysis: z.string().nullish(),
  rubric: z.array(z.string()).nullish(),
  teacher_comment: z.string().nullish(),
});

const studentHiddenFeedSchema = z.object({
  student_name: z.string().default(''),
  term_id: id.optional(),
  show_answers: z.boolean().default(false),
  terms: z.array(academicTermSchema).default([]),
  items: z.array(studentHiddenMistakeSchema).default([]),
});

const studentReleasedFeedSchema = studentHiddenFeedSchema.extend({
  items: z.array(studentReleasedMistakeSchema).default([]),
});

export type AcademicTerm = z.output<typeof academicTermSchema>;
export type ClassMistakeItem = z.output<typeof classMistakeItemSchema>;
export type StudentMistakeSummary = z.output<typeof studentMistakeSummarySchema>;
export type StudentTermMistake = z.output<typeof studentTermMistakeSchema>;
export type ClassMistakeHubData = z.output<typeof classMistakeHubSchema>;
export type StudentTermLedger = z.output<typeof studentTermLedgerSchema>;
export type StudentMistakeItem = z.output<typeof studentReleasedMistakeSchema>;
export type StudentMistakeFeed = z.output<typeof studentReleasedFeedSchema>;

// Never allows elevating raw.show_answers=false to true.
export function parseStudentMistakeFeed(raw: unknown): StudentMistakeFeed {
  const probe = studentHiddenFeedSchema.parse(raw);
  if (!probe.show_answers) {
    return { ...probe, show_answers: false };
  }
  const full = studentReleasedFeedSchema.parse(raw);
  return { ...full, show_answers: true };
}

export interface ClassMistakeClient {
  loadHub(params: { termId?: string; source?: SourceFilter }, signal?: AbortSignal): Promise<ClassMistakeHubData>;
  loadStudentLedger(
    studentId: string,
    params: { termId: string; source: SourceFilter },
    signal?: AbortSignal,
  ): Promise<StudentTermLedger>;
  assembleReviewPaper(input: {
    term_id: string;
    source: SourceFilter;
    question_ids: string[];
  }): Promise<{ paper_id: string; title: string; count: number }>;
  generatePersonalDrill(input: {
    student_id: string;
    term_id: string;
    source: SourceFilter;
    mistake_ids: string[];
  }): Promise<{ assessment_id: string; title: string; count: number }>;
}

export interface StudentMistakeClient {
  load(params: { termId?: string; source?: SourceFilter }, signal?: AbortSignal): Promise<StudentMistakeFeed>;
  updateMastery(mistakeId: string, state: MasteryState): Promise<{ mistake_id: string; mastery_state: MasteryState }>;
}

function query(params: { termId?: string; source?: SourceFilter }) {
  const q = new URLSearchParams();
  if (params.termId) q.set('term_id', params.termId);
  if (params.source && params.source !== 'all') q.set('source', params.source);
  const qs = q.toString();
  return qs ? `?${qs}` : '';
}

export function createClassMistakeClient(send: typeof fetch = (...a) => fetch(...a)): ClassMistakeClient {
  return {
    async loadHub(params, signal) {
      return classMistakeHubSchema.parse(await vnextFetchJson(send, 'mistakes/hub' + query(params), undefined, signal));
    },
    async loadStudentLedger(studentId, params, signal) {
      return studentTermLedgerSchema.parse(
        await vnextFetchJson(send, `mistakes/students/${pathSegment(studentId)}` + query(params), undefined, signal),
      );
    },
    async assembleReviewPaper(input) {
      return z.object({ paper_id: id, title: id, count: z.int().nonnegative() }).parse(
        await vnextFetchJson(send, 'mistakes/review-papers', input),
      );
    },
    async generatePersonalDrill(input) {
      return z.object({ assessment_id: id, title: id, count: z.int().nonnegative() }).parse(
        await vnextFetchJson(send, 'mistakes/personal-drills', input),
      );
    },
  };
}

export function createStudentMistakeClient(send: typeof fetch = (...a) => fetch(...a)): StudentMistakeClient {
  return {
    async load(params, signal) {
      return parseStudentMistakeFeed(await vnextFetchJson(send, 'student/mistakes' + query(params), undefined, signal));
    },
    async updateMastery(mistakeId, state) {
      return z.object({ mistake_id: id, mastery_state: masteryStateSchema }).parse(
        await vnextFetchJson(send, `student/mistakes/${pathSegment(mistakeId)}/mastery`, { mastery_state: state }),
      );
    },
  };
}

export const classMistakeClient = createClassMistakeClient();
export const studentMistakeClient = createStudentMistakeClient();
