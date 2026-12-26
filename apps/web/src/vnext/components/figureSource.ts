import type { FigureKind, Panel } from '../api/library';
import type { Assignment } from '../api/student';

export interface RenderPanel extends Omit<Panel, 'panel_label'> {
  panel_label?: string;
  figure_kind?: FigureKind;
  carrier: 'svg' | 'pending' | 'raster';
  svg_content?: string | null;
  clean_illustration?: string | null;
  evidence_unit_id?: string;
}

// The public projection omits figure_kind. Its only bitmap field comes
// from clean_illustrations, never from the original page or a crop.
export function studentPanels(item: Assignment['items'][number]): RenderPanel[] {
  return item.figures.map(({ svg, png, ...owner }) => {
    if (svg && !png) return { ...owner, carrier: 'svg', svg_content: svg };
    if (png && !svg) return { ...owner, carrier: 'raster', figure_kind: 'illustration', clean_illustration: png };
    return { ...owner, carrier: 'pending' };
  });
}

const tags = new Set([
  'svg', 'g', 'defs', 'path', 'circle', 'ellipse', 'line', 'polyline', 'polygon',
  'rect', 'text', 'tspan', 'marker', 'clipPath', 'linearGradient', 'radialGradient', 'stop',
]);
const geometry = 'path,line,polyline,polygon,rect,circle,ellipse';
const attributes = new Set([
  'xmlns', 'id', 'viewBox', 'width', 'height', 'x', 'y', 'x1', 'x2', 'y1', 'y2',
  'cx', 'cy', 'r', 'rx', 'ry', 'dx', 'dy', 'points', 'd', 'fill', 'stroke',
  'stroke-width', 'stroke-dasharray', 'stroke-linecap', 'stroke-linejoin', 'fill-rule',
  'transform', 'opacity', 'fill-opacity', 'stroke-opacity', 'text-anchor', 'dominant-baseline',
  'font-size', 'font-weight', 'font-family', 'offset', 'stop-color', 'stop-opacity',
  'marker-width', 'marker-height', 'markerWidth', 'markerHeight', 'refX', 'refY',
  'orient', 'marker-end', 'marker-start', 'clip-path',
]);

// Recheck the passive subset and serialize only the root. The SVG is never
// inserted as HTML, and no evidence URL participates in resolving a panel.
function vector(raw: string) {
  if (new TextEncoder().encode(raw).length > 100_000 || /<!|<\?/.test(raw)) return;
  const root = new DOMParser().parseFromString(raw, 'image/svg+xml').documentElement;
  if (root.tagName !== 'svg' || !root.querySelector(geometry)) return;
  const box = root.getAttribute('viewBox')?.trim().split(/[\s,]+/).map(Number);
  if (box?.length !== 4 || !box.every(Number.isFinite) || box[2] <= 0 || box[3] <= 0) return;
  for (const el of [root, ...root.querySelectorAll('*')]) {
    if (!tags.has(el.tagName)) return;
    for (const { name, value } of el.attributes) {
      if (!attributes.has(name)) return;
      if (name === 'xmlns') {
        if (value !== 'http://www.w3.org/2000/svg') return;
      } else if (/url\s*\(|[\\<>]|javascript:|data:|https?:|\/\//i.test(value)) return;
    }
  }
  root.setAttribute('xmlns', 'http://www.w3.org/2000/svg');
  const xml = new XMLSerializer().serializeToString(root);
  return 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(xml);
}

export function figureSource(panel: RenderPanel) {
  if (panel.carrier === 'svg' && typeof panel.svg_content === 'string') return vector(panel.svg_content);
  if (panel.carrier !== 'raster' || panel.figure_kind !== 'illustration' || panel.svg_content) return;
  if (typeof panel.clean_illustration !== 'string') return;
  const png = panel.clean_illustration.replace(/\s/g, '');
  if (png && /^iVBORw0KGgo[A-Za-z0-9+/]*={0,2}$/.test(png)) return 'data:image/png;base64,' + png;
}
