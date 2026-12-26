import { z } from 'zod';

export const id = z.string().min(1);
export const units = z.int32().nonnegative();
export const source = z.enum(['unknown', 'printed', 'official', 'teacher_policy']);
export const media = z.enum(['text_only', 'per_option_figures', 'shared_stem_diagram']);
export const layout = z.enum(['auto', 'inline-4', 'grid-2', 'list']);
export const kind = z.enum([
  'geometry', 'function_plot', 'number_line', 'coordinate', 'solid_geometry',
  'circuit', 'statistical_chart', 'illustration',
]);
export const part = z.object({ id, stem: z.string(), option_media_mode: media });
export const option = z.object({
  part_id: id.nullish(), key: z.string().regex(/^[A-H]$/), text: z.string(),
});

export const panel = z.object({
  scope: z.enum(['stem', 'part', 'option']),
  part_id: id.nullish(),
  option_key: option.shape.key.nullish(),
  panel_index: z.int().min(1).max(12),
  panel_label: z.string().default(''),
});

export type Panel = z.output<typeof panel>;
export type FigureKind = z.infer<typeof kind>;
export type OptionLayout = z.infer<typeof layout>;
export type MediaMode = z.infer<typeof media>;
export type Part = z.infer<typeof part>;
export type Option = z.infer<typeof option>;

export function validOwner(p: Panel) {
  if (p.scope === 'option') return !!p.option_key;
  return !p.option_key && (p.scope === 'part' ? !!p.part_id : !p.part_id);
}

// Go []byte fields use JSON base64, never a URL or an object storage key.
const evidence = panel.extend({
  teacher_approved: z.literal(true),
  evidence_page: id,
  evidence_unit_id: id,
  region_id: id,
  segment_no: z.int().nonnegative().max(32767),
  bounds: z.tuple([units, units, units, units]),
});

export const figure = z.discriminatedUnion('carrier', [
  evidence.extend({
    figure_kind: kind,
    carrier: z.literal('svg'),
    svg_content: id,
    python_source: z.string().nullish(),
    clean_illustration: z.null().optional(),
  }),
  evidence.extend({
    figure_kind: z.literal('illustration'),
    carrier: z.literal('raster'),
    clean_illustration: id,
    svg_content: z.literal('').optional(),
    python_source: z.null().optional(),
  }),
]).refine(validOwner).refine(({ bounds: [x1, y1, x2, y2] }) => x1 < x2 && y1 < y2);

export const node = z.object({
  id, subject: id, name: id, parent_id: id.nullish(),
  dimension: z.enum(['knowledge_point', 'category', 'difficulty']),
});

export const question = z.object({
  id, expected_version: units, subject: id, type: id, stem: id, answer: id, analysis: z.string().optional(),
  option_layout: layout.optional(), option_media_mode: media.optional(),
  // Missing collections inherit from the previous immutable revision.
  tags: z.array(id).nullish(), parts: z.array(part).nullish(),
  options: z.array(option).nullish(), figures: z.array(figure).nullish(),
});

export const paper = z.object({
  id, expected_version: units, title: id,
  slots: z.array(z.object({
    id, revision_id: id, section_title: z.string(), display_no: z.string(),
    max_units: units.nullish(), score_source: source.optional(),
  })).min(1),
});

export type Question = z.input<typeof question>;
export type Paper = z.input<typeof paper>;
export type QuestionFigure = z.input<typeof figure>;
