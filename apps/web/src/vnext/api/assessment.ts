import { z } from 'zod';
import { id, source, units } from './library';

const scoring = z.enum(['points', 'mastery_only']);
const revision = z.int().positive();
const version = z.int32().positive();
const rate = z.number().min(0).max(1).nullish();
const outcome = z.enum(['ungraded', 'correct', 'partial', 'wrong', 'blank', 'unreadable', 'missing', 'exempt']);
const state = z.enum([
  'staged', 'blocked', 'queued', 'grading', 'verifying', 'awaiting_decision', 'graded', 'failed', 'superseded',
]);
const item = z.object({
  id, stem: z.string().optional(),
  leaves: z.array(z.object({
    id, standard: id, max_units: units.nullish(), score_source: source.optional(),
  })).min(1),
});
const base = z.object({
  id, scope_id: id, term_id: id, category: z.enum(['homework', 'exit_ticket', 'midterm', 'final']),
  delivery_mode: z.enum(['online_submit', 'teacher_upload']), scoring_mode: scoring,
});
export const assessment = z.discriminatedUnion('binding_mode', [
  base.extend({
    binding_mode: z.literal('bound_paper'), paper_revision_id: id,
    items: z.array(item.extend({ stem: z.literal('').optional() })).nullish(),
  }),
  base.extend({
    binding_mode: z.literal('free'), paper_revision_id: z.null().optional(),
    items: z.array(item.extend({ stem: id })).min(1),
  }),
]).refine(input => input.items?.every(row => row.leaves.every(leaf =>
  input.scoring_mode === 'points' ? leaf.max_units != null : leaf.max_units == null,
)) ?? true);

const target = z.object({
  attempt_id: id, run_id: id, scoring_leaf_id: id, expected_version: units, reason: id,
});
const score = target.extend({ outcome, earned_units: units.nullable() });
const release = z.object({
  participant_id: id, attempt_id: id, input_revision: revision, expected_return_no: units,
});
export const choice = z.enum([
  'confirm', 'request_evidence', 'manual_review', 'bind', 'keep_anonymous', 'confirm_shared', 'defer', 'resume',
]);
export const commands = {
  participants: z.object({ participant_id: id, label: id, student_id: id.nullish(), exemption_reason: z.string().optional() }),
  submissions: z.object({ participant_id: id, previous_attempt_id: id.nullish(), pages: z.array(id).min(1) }),
  collection: z.object({ input_revision: revision, state: z.enum(['sealed', 'reopened']) }),
  claim: z.object({ participant_id: id, attempt_id: id, student_id: id }),
  grades: score,
  proposals: score,
  undo: target,
  decisions: z.object({ card_id: id, expected_version: version, option_key: choice }),
  return: release,
  withdraw: release,
  visibility: z.object({ show_answers: z.boolean() }),
  drills: z.object({ origin_event_id: id, drill_attempt: version, mastered: z.boolean() }),
};

export const receipt = z.object({
  id: id.optional(), version: version.optional(), input_revision: revision.optional(),
  run_id: id.optional(), card_id: id.optional(), state: id.optional(),
});

export const report = z.object({
  input_revision: revision, scoring_mode: scoring, applicable: units,
  average_units: z.number().nonnegative().nullish(), correct_rate: rate,
  items: z.array(z.object({
    order_index: version, assessment_item_id: id, applicable: units, correct_rate: rate,
  })).nullish().transform(rows => rows ?? []),
  weak_tags: z.array(z.object({
    node_id: id, display_name: z.string().min(1), people: units, mistakes: units,
  })).nullish().transform(rows => rows ?? []),
});

const participant = z.object({
  participant_id: id, student_id: id.nullish(), label: z.string().nullish(),
  exemption: z.string().nullish(), return_no: version.nullish(), attempt_id: id.nullish(),
  run_id: id.nullish(), state: state.nullish(),
  pages: z.array(id).nullish().transform(rows => rows ?? []),
  results: z.array(z.object({
    scoring_leaf_id: id, version, outcome, earned_units: units.nullish(),
    teacher_locked: z.boolean(), origin_event_id: id.nullish(),
  })).nullish().transform(rows => rows ?? []),
});

const card = z.object({
  card_id: id, expected_version: version, kind: z.enum(['claim', 'whole', 'partial', 'score']),
  state: z.enum(['pending', 'deferred']), participant_id: id, candidate_student_id: id.optional(),
  scoring_leaf_id: id.optional(), outcome: outcome.optional(), earned_units: units.optional(),
  page_ids: z.array(id).nullish().transform(rows => rows ?? []),
  options: z.array(choice).min(1).max(4),
}).refine(input => {
  if (input.state === 'deferred') return input.options.length === 1 && input.options[0] === 'resume';
  const allowed = {
    claim: ['bind', 'keep_anonymous', 'defer'],
    partial: ['confirm_shared', 'defer'],
    whole: ['confirm_shared', 'defer'],
    score: ['confirm', 'request_evidence', 'manual_review', 'defer'],
  };
  if (new Set(input.options).size !== input.options.length) return false;
  return input.options.every(key => allowed[input.kind].includes(key));
});

export const workspace = z.object({
  delivery_mode: z.enum(['online_submit', 'teacher_upload']).optional(),
  available_students: z.array(z.object({ id, name: id })).optional(),
  input_revision: revision,
  collection_state: z.enum(['draft', 'open', 'sealed', 'reopened', 'archived']),
  report_state: z.enum(['dirty', 'building', 'ready', 'failed']),
  show_answers: z.boolean().nullish().transform(show => show === true),
  participants: z.array(participant),
  leaves: z.array(z.object({
    order_index: version, display_no: z.string().optional(), part_label: z.string().optional(),
    scoring_leaf_id: id, item_id: id, standard: z.string().nullish(), max_units: units.nullish(),
  })).nullish().transform(rows => rows ?? []),
  // A malformed queue must never be treated as completed.
  cards: z.array(card),
});

export { outcome };
export type Outcome = z.infer<typeof outcome>;
export type Assessment = z.input<typeof assessment>;
export type Command = keyof typeof commands;
export type Payload<K extends Command> = z.input<(typeof commands)[K]>;
export type Receipt = z.infer<typeof receipt>;
export type Report = z.output<typeof report>;
export type Workspace = z.output<typeof workspace>;
export type Participant = Workspace['participants'][number];
export type AssessmentCard = Workspace['cards'][number];
