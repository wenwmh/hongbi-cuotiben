import { useId, useMemo, useState, type CSSProperties } from 'react';
import { sanitizeSvgClient } from '@/components/SvgFigure';
import { MathText } from '@/components/MathText';
import type { LessonFigure } from './lessonModel';

function printSvg(raw: string, id: string, explain: boolean) {
  const safe = sanitizeSvgClient(raw, id + '-source');
  if (!safe || !explain) return safe;
  const svg = new DOMParser().parseFromString(safe, 'image/svg+xml').documentElement;
  // Apply textures to existing highlighted regions only. Never infer constructions
  // or paint a region that wasn't explicitly shaded in the teaching diagram.
  const colors = new Map<string, string>();
  for (const region of svg.querySelectorAll('polygon[fill], path[fill], rect[fill]')) {
    const fill = region.getAttribute('fill')?.toLowerCase() ?? '';
    if (!/^#[\da-f]{6}$/.test(fill)) continue;
    const rgb = [1, 3, 5].map(i => Number.parseInt(fill.slice(i, i+2), 16));
    if (Math.min(...rgb) < 160 || Math.max(...rgb) - Math.min(...rgb) < 10) continue;
    if (!colors.has(fill)) colors.set(fill, colors.size % 2 ? 'dots' : 'lines');
    region.setAttribute('fill', 'url(#' + id + '-lp-' + colors.get(fill) + ')');
  }
  return new XMLSerializer().serializeToString(svg);
}

function Texture({ id }: { id: string }) {
  return (
    <svg aria-hidden="true" width="0" height="0" className="absolute">
      <defs>
        <pattern id={id + '-lp-lines'} width="3.5pt" height="3.5pt" patternTransform="rotate(45)" patternUnits="userSpaceOnUse">
          <rect width="100%" height="100%" fill="var(--tint-a)" />
          <path d="M1 0V6" stroke="var(--aux)" strokeOpacity=".45" strokeWidth=".3pt" />
        </pattern>
        <pattern id={id + '-lp-dots'} width="3pt" height="3pt" patternUnits="userSpaceOnUse">
          <rect width="100%" height="100%" fill="var(--tint-b)" />
          <circle cx="2" cy="2" r=".4pt" fill="var(--red)" fillOpacity=".4" />
        </pattern>
      </defs>
    </svg>
  );
}

function Figure({ item, index, explain }: { item: LessonFigure; index: number; explain: boolean }) {
  const id = 'lesson-' + useId().replace(/[^a-zA-Z0-9_-]/g, '');
  const svg = useMemo(() => printSvg(item.svg ?? '', id, explain), [item.svg, id, explain]);
  const [failed, setFailed] = useState(false);
  if (!svg && (!item.image || failed)) {
    return <span data-missing="">图 {index + 1} · 请对照原卷</span>;
  }
  return (
    <figure>
      {explain && <Texture id={id} />}
      {svg ? (
        <div className="lp-vector" dangerouslySetInnerHTML={{ __html: svg }} />
      ) : (
        <img alt={item.label} src={item.image} onError={() => setFailed(true)} />
      )}
      <figcaption>图 {index + 1} · <MathText text={item.label} /></figcaption>
    </figure>
  );
}

export function LessonFigures({ items, explain = false }: { items: LessonFigure[]; explain?: boolean }) {
  if (!items.length) return null;
  return (
    <div className="lp-figures" style={{ '--figure-rows': Math.ceil(items.length / 2) } as CSSProperties}>
      {items.map((item, index) => <Figure key={item.image ?? index} item={item} index={index} explain={explain} />)}
    </div>
  );
}
