import { figureSource, type RenderPanel } from '../components/figureSource';
import { validOwner, type MediaMode, type Option, type Part } from './library';

export interface EligibilitySubject {
  figures: RenderPanel[];
  options: Option[];
  parts: Part[];
  option_media_mode: MediaMode;
  pending_review_count?: number;
  figure_cards?: unknown[];
}

export function paperEligibilityReason(item: EligibilitySubject): string | null {
  if ((item.pending_review_count ?? 0) > 0 || (item.figure_cards?.length ?? 0) > 0) {
    return '配图待审校，暂不可出卷';
  }
  const partIds = new Set(item.parts.map(p => p.id));
  const optionKeys = new Set(item.options.map(o => `${o.part_id ?? ''}:${o.key}`));

  for (const fig of item.figures) {
    if (!validOwner({ ...fig, panel_label: fig.panel_label ?? '' })) return '配图归属不完整，暂不可出卷';
    if (fig.scope === 'part' && (!fig.part_id || !partIds.has(fig.part_id))) {
      return '小问配图归属不完整，暂不可出卷';
    }
    if (fig.scope === 'option') {
      if (fig.part_id && !partIds.has(fig.part_id)) return '选项配图归属不完整，暂不可出卷';
      if (item.options.length > 0 && !optionKeys.has(`${fig.part_id ?? ''}:${fig.option_key ?? ''}`)) {
        return '选项配图归属不完整，暂不可出卷';
      }
    }
    if (fig.carrier === 'pending') return '含待确认数理图，暂不可出卷';
    if (!figureSource(fig)) return '含无效或未确认配图，暂不可出卷';
  }

  if (item.options.length > 0) {
    const partMap = new Map(item.parts.map(p => [p.id, p]));
    const groups = new Map<string | null, Option[]>();
    for (const opt of item.options) {
      const key = opt.part_id ?? null;
      const bucket = groups.get(key);
      if (bucket) bucket.push(opt);
      else groups.set(key, [opt]);
    }
    for (const [partId, opts] of groups) {
      const partObj = partId ? partMap.get(partId) : undefined;
      if (partId && !partObj) return '选项归属小问不存在，暂不可出卷';
      const mode = partObj ? partObj.option_media_mode : item.option_media_mode;
      if (mode !== 'per_option_figures') continue;
      for (const opt of opts) {
        const hasFig = item.figures.some(
          f => f.scope === 'option' && f.option_key === opt.key && (f.part_id ?? null) === partId,
        );
        if (!hasFig) return '选项配图不完整，暂不可出卷';
      }
    }
  }
  return null;
}

export function isPaperEligible(item: EligibilitySubject): boolean {
  return paperEligibilityReason(item) === null;
}

export interface FigureTarget {
  key: string;
  label: string;
  figure_id?: string;
  scope: 'stem' | 'part' | 'option';
  part_id?: string | null;
  option_key?: string | null;
  panel_index: number;
}

export type TargetPanel = RenderPanel & { figure_id?: string };

export function figureTargetKey(f: Pick<FigureTarget, 'figure_id' | 'scope' | 'part_id' | 'option_key' | 'panel_index'>): string {
  if (f.figure_id) return `id:${f.figure_id}`;
  return `${f.scope}:${f.part_id ?? ''}:${f.option_key ?? ''}:${f.panel_index}`;
}

export function buildFigureTargets(figures: TargetPanel[], parts: Part[]): FigureTarget[] {
  const partOrder = new Map(parts.map((p, idx) => [p.id, idx + 1]));
  const seen = new Set<string>();
  const targets: FigureTarget[] = [];

  for (const fig of figures) {
    const key = figureTargetKey(fig);
    if (seen.has(key)) continue;
    seen.add(key);

    const panelName = fig.panel_label?.trim() || `图${fig.panel_index}`;
    let prefix = '题干';
    if (fig.scope === 'option') {
      const partNo = fig.part_id ? partOrder.get(fig.part_id) : undefined;
      prefix = partNo ? `第 ${partNo} 小问 · 选项 ${fig.option_key}` : `选项 ${fig.option_key}`;
    } else if (fig.scope === 'part') {
      const partNo = fig.part_id ? partOrder.get(fig.part_id) : undefined;
      prefix = partNo ? `第 ${partNo} 小问` : `小问 ${fig.part_id ?? ''}`;
    }

    targets.push({
      key,
      label: `${prefix} · ${panelName}`,
      figure_id: fig.figure_id,
      scope: fig.scope,
      part_id: fig.part_id ?? null,
      option_key: fig.option_key ?? null,
      panel_index: fig.panel_index,
    });
  }
  return targets;
}

export interface TaxonomyItem {
  id: string;
  parent_id?: string | null;
}

export function buildTaxonomyChildrenMap<T extends TaxonomyItem>(nodes: T[]): Map<string | null, T[]> {
  const byParent = new Map<string | null, T[]>();
  const idSet = new Set(nodes.map(n => n.id));
  for (const node of nodes) {
    const parentKey = node.parent_id && idSet.has(node.parent_id) ? node.parent_id : null;
    const bucket = byParent.get(parentKey);
    if (bucket) bucket.push(node);
    else byParent.set(parentKey, [node]);
  }
  return byParent;
}

export function collectDescendantIds(nodes: TaxonomyItem[], rootId: string): Set<string> {
  const byParent = buildTaxonomyChildrenMap(nodes);
  const result = new Set<string>([rootId]);
  const queue = [rootId];
  while (queue.length > 0) {
    const current = queue.shift()!;
    for (const child of byParent.get(current) ?? []) {
      if (!result.has(child.id)) {
        result.add(child.id);
        queue.push(child.id);
      }
    }
  }
  return result;
}
