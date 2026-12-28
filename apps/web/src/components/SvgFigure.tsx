import { useId, useMemo, useState } from 'react';
import { Maximize2 } from 'lucide-react';
import { ModalDialog, cn } from './ui/primitives';

const ALLOWED_SVG_TAGS = new Set([
  'svg',
  'g',
  'path',
  'line',
  'rect',
  'circle',
  'ellipse',
  'polygon',
  'polyline',
  'text',
  'tspan',
  'defs',
  'marker',
  'title',
  'desc',
]);

const ALLOWED_SVG_ATTRS = new Set([
  'viewbox',
  'width',
  'height',
  'x',
  'y',
  'x1',
  'y1',
  'x2',
  'y2',
  'dx',
  'dy',
  'cx',
  'cy',
  'r',
  'rx',
  'ry',
  'd',
  'points',
  'fill',
  'fill-opacity',
  'fill-rule',
  'stroke',
  'stroke-width',
  'stroke-opacity',
  'stroke-dasharray',
  'stroke-linecap',
  'stroke-linejoin',
  'opacity',
  'font-size',
  'font-family',
  'font-weight',
  'font-style',
  'text-anchor',
  'dominant-baseline',
  'transform',
  'marker-end',
  'marker-start',
  'marker-mid',
  'id',
  'refx',
  'refy',
  'markerwidth',
  'markerheight',
  'markerunits',
  'orient',
]);

const SAFE_ATTR_VALUE = /^(?!.*(?:javascript:|data:|expression\s*\(|url\s*\(\s*["']?\s*(?:https?:|\/\/|data:|javascript:)))[\s\S]*$/i;

function cloneAllowedElement(el: Element, outDoc: XMLDocument, safePrefix?: string): Element | null {
  const tag = el.localName.toLowerCase();
  if (!ALLOWED_SVG_TAGS.has(tag)) return null;
  const clean = outDoc.createElementNS('http://www.w3.org/2000/svg', tag);

  for (const attr of Array.from(el.attributes)) {
    const name = attr.name.toLowerCase();
    if (!ALLOWED_SVG_ATTRS.has(name)) continue;
    if (!SAFE_ATTR_VALUE.test(attr.value)) continue;
    let nextValue = attr.value;
    // marker-* / fill / stroke 中若使用 url(...) 仅允许同文档 #id 引用
    if (/url\s*\(/i.test(nextValue)) {
      const m = nextValue.trim().match(/^url\(\s*#([a-zA-Z0-9_-]+)\s*\)$/);
      if (!m) continue;
      if (safePrefix) {
        nextValue = `url(#${safePrefix}-${m[1]})`;
      }
    } else if (name === 'id' && safePrefix) {
      const trimmedId = nextValue.trim();
      if (/^[a-zA-Z0-9_-]+$/.test(trimmedId)) {
        nextValue = `${safePrefix}-${trimmedId}`;
      }
    }
    clean.setAttribute(attr.name, nextValue);
  }

  for (const child of Array.from(el.childNodes)) {
    if (child.nodeType === Node.TEXT_NODE) {
      if (tag === 'text' || tag === 'tspan' || tag === 'title' || tag === 'desc') {
        clean.appendChild(outDoc.createTextNode(child.textContent ?? ''));
      }
    } else if (child.nodeType === Node.ELEMENT_NODE) {
      const sanitizedChild = cloneAllowedElement(child as Element, outDoc, safePrefix);
      if (sanitizedChild) clean.appendChild(sanitizedChild);
    }
  }
  return clean;
}

/** 使用 XML DOMParser 严格解析并按元素/属性白名单重建单一 <svg> 根节点，杜绝草稿实时预览中的 DOM XSS；支持按 idPrefix 隔离同页多 SVG 的 id/url(#...) 命名空间 */
export function sanitizeSvgClient(raw: string, idPrefix?: string): string {
  const trimmed = raw.trim();
  if (!trimmed || typeof DOMParser === 'undefined') return '';
  try {
    const doc = new DOMParser().parseFromString(trimmed, 'image/svg+xml');
    if (doc.getElementsByTagName('parsererror').length > 0) return '';
    const root = doc.documentElement;
    if (!root || root.localName.toLowerCase() !== 'svg') return '';
    // 拒绝文档内带有非 SVG 前置/后置注入元素
    if (doc.childNodes.length !== 1) return '';

    const safePrefix = idPrefix?.replace(/[^a-zA-Z0-9_-]/g, '') || undefined;
    const outDoc = document.implementation.createDocument('http://www.w3.org/2000/svg', 'svg', null);
    const rebuilt = cloneAllowedElement(root, outDoc, safePrefix);
    if (!rebuilt) return '';
    // createElementNS already supplies the SVG namespace. A plain xmlns
    // attribute can be serialized twice and break the print texture pass.
    return new XMLSerializer().serializeToString(rebuilt);
  } catch {
    return '';
  }
}

export function SvgFigure({
  svg,
  caption,
  className,
}: {
  svg: string | null | undefined;
  caption?: string | null;
  className?: string;
}) {
  const [expanded, setExpanded] = useState(false);
  const reactId = useId();
  const idPrefix = useMemo(() => `svg-${reactId.replace(/[^a-zA-Z0-9_-]/g, '')}`, [reactId]);
  const safeSvg = useMemo(() => (svg ? sanitizeSvgClient(svg, idPrefix) : ''), [svg, idPrefix]);
  const modalSafeSvg = useMemo(
    () => (svg && expanded ? sanitizeSvgClient(svg, `${idPrefix}-modal`) : ''),
    [svg, expanded, idPrefix],
  );

  if (!safeSvg) return null;

  return (
    <>
      <div
        className={cn(
          'group relative inline-flex max-w-full flex-col items-center rounded-[6px] border border-[var(--border-default)] bg-white p-3',
          className,
        )}
      >
        <button
          type="button"
          onClick={() => setExpanded(true)}
          aria-label={caption ? `放大查看矢量配图：${caption}` : '放大查看矢量配图'}
          className="block w-full overflow-hidden rounded-[4px] bg-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--brand)] cursor-zoom-in"
        >
          <div
            className="max-h-56 w-full overflow-hidden [&>svg]:mx-auto [&>svg]:max-h-52 [&>svg]:max-w-full [&>svg]:h-auto"
            dangerouslySetInnerHTML={{ __html: safeSvg }}
          />
        </button>
        {caption && <p className="mt-1.5 text-[11px] text-[var(--ink-muted)]">{caption}</p>}
        <button
          type="button"
          onClick={() => setExpanded(true)}
          aria-label="放大矢量配图"
          className="absolute right-2 top-2 rounded-[4px] bg-black/60 p-1.5 text-white transition-opacity duration-150 [@media(hover:hover)]:opacity-0 [@media(hover:hover)]:group-hover:opacity-100 group-focus-within:opacity-100 focus-visible:opacity-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--brand)] cursor-pointer"
        >
          <Maximize2 className="h-3.5 w-3.5" />
        </button>
      </div>

      <ModalDialog
        open={expanded}
        onOpenChange={setExpanded}
        title={caption || '矢量配图预览'}
        widthClass="max-w-2xl"
      >
        <div
          className="flex justify-center rounded-[6px] border border-[var(--border-default)] bg-white p-6 [&>svg]:max-h-[65dvh] [&>svg]:max-w-full [&>svg]:h-auto"
          dangerouslySetInnerHTML={{ __html: modalSafeSvg || safeSvg }}
        />
      </ModalDialog>
    </>
  );
}
