import { useMemo } from 'react';
import { MathText } from '@/components/MathText';
import type { MediaMode, Option, OptionLayout, Part } from '../api/library';
import { panel, validOwner } from '../api/library';
import { figureSource, type RenderPanel } from './figureSource';
import '../styles/figures.css';

export interface FigureGroup {
  figures: readonly RenderPanel[];
  options?: readonly Option[];
  parts?: readonly Part[];
  option_layout?: OptionLayout;
  option_media_mode?: MediaMode;
}

function owner(scope: string, part?: string | null, key?: string | null) {
  return JSON.stringify([scope, part ?? null, key ?? null]);
}

function groupPanels(figures: readonly RenderPanel[]) {
  const groups = new Map<string, RenderPanel[]>();
  const occupied = new Set<string>();
  for (const figure of figures) {
    const parsed = panel.safeParse(figure);
    if (!parsed.success || !validOwner(parsed.data)) continue;
    const unit = figure.evidence_unit_id;
    if (unit && occupied.has(unit)) continue;
    const key = owner(figure.scope, figure.part_id, figure.option_key);
    const group = groups.get(key) ?? [];
    if (group.some(p => p.panel_index === figure.panel_index)) continue;
    if (unit) occupied.add(unit);
    group.push(figure);
    groups.set(key, group);
  }
  for (const group of groups.values()) group.sort((a, b) => a.panel_index - b.panel_index);
  return groups;
}

function PanelImage({ figure }: { figure: RenderPanel }) {
  const src = useMemo(() => figureSource(figure), [figure]);
  return (
    <figure>
      {src ? <img src={src} alt={figure.panel_label || (figure.option_key ? `选项 ${figure.option_key} 配图` : '题目配图')} />
        : <span className="vn-pending">{figure.figure_kind === 'illustration' ? '插画待确认' : '矢量配图待确认'}</span>}
      {figure.panel_label && <figcaption>{figure.panel_label}</figcaption>}
    </figure>
  );
}

export function QuestionFigureRenderer({
  figures, parts = [], options = [], option_layout = 'auto', option_media_mode = 'text_only',
}: FigureGroup) {
  const groups = useMemo(() => groupPanels(figures), [figures]);

  function panels(key: string) {
    const group = groups.get(key);
    if (!group) return null;
    return <div className="vn-panels">
      {group.map(figure => <PanelImage key={figure.panel_index} figure={figure} />)}
    </div>;
  }

  function choices(part: string | null, mode: MediaMode) {
    const items = new Map<string, string>();
    for (const option of options) {
      if ((option.part_id ?? null) === part) items.set(option.key, option.text);
    }
    if (mode === 'per_option_figures') {
      for (const [figure] of groups.values()) {
        if (figure.scope === 'option' && (figure.part_id ?? null) === part && figure.option_key &&
            !items.has(figure.option_key)) {
          items.set(figure.option_key, '');
        }
      }
    }
    if (!items.size) return null;
    return (
      <ol className="vn-options" data-layout={option_layout}>
        {Array.from(items.keys()).sort().map(key => (
          <li key={key}>
            <b>{key}.</b>
            <div>
              {items.get(key) && <MathText text={items.get(key)} />}
              {mode === 'per_option_figures' && panels(owner('option', part, key))}
            </div>
          </li>
        ))}
      </ol>
    );
  }

  return (
    <div className="vn-figures">
      {panels(owner('stem'))}
      {choices(null, option_media_mode)}
      {parts.map(part => (
        <section key={part.id}>
          <MathText text={part.stem} />
          {panels(owner('part', part.id))}
          {choices(part.id, part.option_media_mode)}
        </section>
      ))}
    </div>
  );
}
