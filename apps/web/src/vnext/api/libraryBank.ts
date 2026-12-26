import { z } from 'zod';
import { getSessionAbortSignal } from '@/lib/sessionChanges';
import type { Decision, ReviewCard } from '../components/decisions';
import type { RenderPanel } from '../components/figureSource';
import { RequestError, VersionConflict } from './client';
import { id, kind, layout, media, option, panel, part, validOwner } from './library';

export const figureChoice = z.enum(['approve_svg', 'redraw', 'upload_svg', 'defer']);
export type FigureChoice = z.infer<typeof figureChoice>;

const renderPanelSchema = panel.extend({
  figure_kind: kind.optional(),
  carrier: z.enum(['svg', 'pending', 'raster']),
  svg_content: z.string().nullish(),
  clean_illustration: z.string().nullish(),
  evidence_unit_id: z.string().optional(),
}).refine(validOwner);

export const taxonomyNodeSchema = z.object({
  id,
  parent_id: id.nullish(),
  name: id,
  question_count: z.int().nonnegative().default(0),
});

export const questionTagSchema = z.object({
  node_id: id,
  name: id,
  is_primary: z.boolean(),
});

const figureCardSchema = z.object({
  card_id: id,
  expected_version: z.int().nonnegative(),
  panel_index: z.int().min(1).max(12),
  subject: id,
  question: id,
  detail: z.string().optional(),
  pages: z.array(z.object({ id, caption: z.string() })).default([]),
  options: z.array(z.object({ key: figureChoice, label: id })).min(1),
  affirmative: figureChoice.optional(),
  proposed_figures: z.array(renderPanelSchema).default([]),
});

export const libraryQuestionSchema = z.object({
  id,
  version: z.int().positive().default(1),
  kind: z.enum(['choice', 'boolean', 'fill', 'written']).default('choice'),
  stem: id,
  option_layout: layout.default('auto'),
  option_media_mode: media.default('text_only'),
  parts: z.array(part).default([]),
  options: z.array(option).default([]),
  figures: z.array(renderPanelSchema).default([]),
  tags: z.array(questionTagSchema).default([]),
  figure_cards: z.array(figureCardSchema).default([]),
  updated_at: z.string().default(''),
});

export const librarySnapshotSchema = z.object({
  taxonomy: z.array(taxonomyNodeSchema).default([]),
  questions: z.array(libraryQuestionSchema).default([]),
});

export type TaxonomyNode = z.output<typeof taxonomyNodeSchema>;
export type QuestionTag = z.output<typeof questionTagSchema>;
export type FigureCardDTO = z.output<typeof figureCardSchema>;
export type LibraryQuestion = z.output<typeof libraryQuestionSchema>;
export type LibrarySnapshot = z.output<typeof librarySnapshotSchema>;

export interface TagUpdateInput {
  primary_node_id: string | null;
  secondary_node_ids: string[];
  expected_version?: number;
}

export interface LibraryClient {
  load(signal?: AbortSignal): Promise<LibrarySnapshot>;
  updateTags(questionId: string, input: TagUpdateInput): Promise<LibraryQuestion>;
  decideFigure(questionId: string, input: Decision<FigureChoice>): Promise<LibraryQuestion>;
  redrawFigure(
    questionId: string,
    panelIndex: number,
    instruction: string,
    expectedVersion?: number,
  ): Promise<LibraryQuestion>;
  loadEvidence(pageId: string, signal?: AbortSignal): Promise<Blob>;
}

export function toFigureReviewCards(q: LibraryQuestion): ReviewCard<FigureChoice>[] {
  return q.figure_cards.map(c => ({
    card_id: c.card_id,
    expected_version: c.expected_version,
    domain: 'extract_figure',
    subject: c.subject,
    question: c.question,
    detail: c.detail,
    pages: c.pages,
    options: c.options,
    affirmative: c.affirmative,
    proposed: {
      figures: c.proposed_figures as RenderPanel[],
      options: q.options,
      parts: q.parts,
      option_layout: q.option_layout,
      option_media_mode: q.option_media_mode,
    },
  }));
}

function segment(value: string) {
  if (!value || value === '.' || value === '..') throw new RequestError(400);
  return encodeURIComponent(value);
}

export function createLibraryClient(send: typeof fetch = (...args) => fetch(...args)): LibraryClient {
  async function request(path: string, body?: object, signal?: AbortSignal, binary = false) {
    const session = getSessionAbortSignal();
    const res = await send('/vnext/' + path, {
      method: body ? 'POST' : 'GET',
      headers: body ? { 'Content-Type': 'application/json' } : undefined,
      body: body && JSON.stringify(body),
      credentials: 'same-origin',
      cache: 'no-store',
      signal: signal ? AbortSignal.any([signal, session]) : session,
    });
    session.throwIfAborted();
    signal?.throwIfAborted();
    if (res.status === 409) throw new VersionConflict();
    if (!res.ok) throw new RequestError(res.status);
    const data: unknown = binary ? await res.blob() : await res.json();
    session.throwIfAborted();
    signal?.throwIfAborted();
    return data;
  }

  return {
    async load(signal?: AbortSignal) {
      return librarySnapshotSchema.parse(await request('library', undefined, signal));
    },
    async updateTags(questionId: string, input: TagUpdateInput) {
      return libraryQuestionSchema.parse(
        await request(`questions/${segment(questionId)}/tags`, input),
      );
    },
    async decideFigure(questionId: string, input: Decision<FigureChoice>) {
      return libraryQuestionSchema.parse(
        await request(`questions/${segment(questionId)}/figure-decisions`, input),
      );
    },
    async redrawFigure(questionId: string, panelIndex: number, instruction: string, expectedVersion?: number) {
      const text = instruction.trim();
      if (!text) throw new RequestError(400);
      return libraryQuestionSchema.parse(
        await request(`questions/${segment(questionId)}/figure-redraw`, {
          panel_index: panelIndex,
          instruction: text,
          ...(expectedVersion !== undefined ? { expected_version: expectedVersion } : {}),
        }),
      );
    },
    async loadEvidence(pageId: string, signal?: AbortSignal) {
      const blob = await request(`pages/${segment(pageId)}`, undefined, signal, true);
      if (!(blob instanceof Blob) || !blob.size || !['image/png', 'image/jpeg'].includes(blob.type)) {
        throw new RequestError(422);
      }
      return blob;
    },
  };
}

export const libraryClient = createLibraryClient();
