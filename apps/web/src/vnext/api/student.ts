import { z } from 'zod';
import { outcome } from './assessment';
import { id, layout, media, option, panel, part, units, validOwner } from './library';

const publicPanel = panel.extend({
  svg: z.string().nullish(),
  png: z.string().nullish(),
  // Reject mixed public/authoring DTOs before stripping unknown fields.
  carrier: z.never().optional(),
  figure_kind: z.never().optional(),
}).refine(validOwner);

const publicItem = z.object({
  id,
  stem: z.string().nullish(),
  section_title: z.string().nullish(),
  display_no: z.string().nullish(),
  option_layout: layout.nullish(),
  option_media_mode: media.nullish(),
  parts: z.array(part).nullish().transform(rows => rows ?? []),
  options: z.array(option).nullish().transform(rows => rows ?? []),
  figures: z.array(publicPanel).nullish().transform(rows => rows ?? []),
});
const releasedItem = publicItem.extend({
  answer: z.string().nullish(),
  analysis: z.string().nullish(),
});

const assignment = z.object({
  participant_id: id,
  attempt_id: id.optional(),
  items: z.array(publicItem),
});
const result = z.object({
  item_id: id, leaf_id: id, outcome, earned_units: units.nullish(), max_units: units.nullish(),
});
const mistake = z.object({
  item_id: id, mistake_id: id, event_id: id, term_id: id,
  wrong_count: z.int().positive(), last_wrong_at: id, mastered: z.boolean().nullish(),
});

const feedback = assignment.extend({
  return_no: z.int32().positive(),
  results: z.array(result),
  mistakes: z.array(mistake).nullish().transform(rows => rows ?? []),
});
const released = feedback.extend({ items: z.array(releasedItem) });

// Every object level is allowlisted. Selecting the hidden schema also strips
// answers from a previously visible response on a live policy change.
export function parseStudent(data: unknown, view: 'assignment'): Assignment;
export function parseStudent(data: unknown, view: 'feedback', showAnswers?: boolean): Feedback;
export function parseStudent(data: unknown, view: 'assignment' | 'feedback', showAnswers = false) {
  if (view === 'assignment') return assignment.parse(data);
  return showAnswers ? released.parse(data) : feedback.parse(data);
}

export type Assignment = z.output<typeof assignment>;
export type Feedback = z.output<typeof released>;
export type Mistake = z.infer<typeof mistake>;
