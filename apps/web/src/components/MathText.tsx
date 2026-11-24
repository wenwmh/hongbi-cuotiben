import React, { useMemo } from 'react';
import katex from 'katex';
import { cn } from './ui/primitives';

type Segment =
  | { type: 'text'; value: string }
  | { type: 'inline'; value: string }
  | { type: 'block'; value: string };

const MAX_TOTAL_CHARS = 20_000;
const MAX_SINGLE_FORMULA_CHARS = 1_200;
const MAX_FORMULAS_PER_BLOCK = 120;
const MAX_CACHE_ENTRIES = 500;

const katexCache = new Map<string, string | null>();

/** 将含 $$...$$、$...$、\[...\]、\(...\) 的文本安全切分为纯文本与公式片段 */
export function parseMathSegments(input: string): Segment[] {
  if (!input) return [];
  if (input.length > MAX_TOTAL_CHARS) {
    return [{ type: 'text', value: input }];
  }
  const pattern = /(\$\$[\s\S]+?\$\$|\\\[[\s\S]+?\\\]|\\\([\s\S]+?\\\)|\$(?:\\.|[^$\\\n])+\$)/g;
  const out: Segment[] = [];
  let cursor = 0;
  let formulaCount = 0;

  for (const match of input.matchAll(pattern)) {
    const idx = match.index ?? 0;
    if (idx > cursor) {
      out.push({ type: 'text', value: input.slice(cursor, idx) });
    }
    const token = match[0];
    if (formulaCount >= MAX_FORMULAS_PER_BLOCK) {
      out.push({ type: 'text', value: token });
      cursor = idx + token.length;
      continue;
    }
    formulaCount += 1;
    if (token.startsWith('$$') && token.endsWith('$$')) {
      out.push({ type: 'block', value: token.slice(2, -2).trim() });
    } else if (token.startsWith('\\[') && token.endsWith('\\]')) {
      out.push({ type: 'block', value: token.slice(2, -2).trim() });
    } else if (token.startsWith('\\(') && token.endsWith('\\)')) {
      out.push({ type: 'inline', value: token.slice(2, -2).trim() });
    } else {
      out.push({ type: 'inline', value: token.slice(1, -1).trim() });
    }
    cursor = idx + token.length;
  }

  if (cursor < input.length) {
    out.push({ type: 'text', value: input.slice(cursor) });
  }
  return out;
}

function parseBareLatex(input: string): Segment[] | null {
  const value = input.trim();
  if (
    value.length > MAX_TOTAL_CHARS ||
    !(/\\[a-zA-Z]+/.test(value) || (/^[\x20-\x7e]+$/.test(value) && /[_^=]/.test(value)))
  ) {
    return null;
  }

  const segments: Segment[] = [];
  const tokens = /\\(?:begin|end)\{[^{}]+\}|\\text\{[^{}\\]*\}|\\(?:[a-zA-Z]+|[^a-zA-Z])|[{}]/g;
  let cursor = 0;
  let groupDepth = 0;
  let environmentDepth = 0;
  const addMath = (end: number) => {
    const tex = value.slice(cursor, end).trim();
    if (tex) segments.push({ type: 'inline', value: tex });
  };

  for (const match of value.matchAll(tokens)) {
    const token = match[0];
    if (token === '{') groupDepth++;
    else if (token === '}') groupDepth--;
    else if (token.startsWith('\\begin{')) environmentDepth++;
    else if (token.startsWith('\\end{')) environmentDepth--;
    else if (groupDepth === 0 && environmentDepth === 0 && token.startsWith('\\text{')) {
      const index = match.index ?? 0;
      addMath(index);
      segments.push({ type: 'text', value: token.slice(6, -1) });
      cursor = index + token.length;
      if (segments.length > MAX_FORMULAS_PER_BLOCK) return null;
    }
  }
  addMath(value.length);
  if (
    groupDepth === 0 &&
    environmentDepth === 0 &&
    segments.every((segment) => segment.type === 'text' || renderKatexSafe(segment.value, false))
  ) {
    return segments;
  }
  return renderKatexSafe(value, false) ? [{ type: 'inline', value }] : null;
}

function renderKatexSafe(tex: string, displayMode: boolean): string | null {
  if (!tex || tex.length > MAX_SINGLE_FORMULA_CHARS) return null;
  const key = (displayMode ? 'B:' : 'I:') + tex;
  if (katexCache.has(key)) {
    const cached = katexCache.get(key) ?? null;
    katexCache.delete(key);
    katexCache.set(key, cached);
    return cached;
  }
  let html: string | null = null;
  try {
    html = katex.renderToString(tex, {
      displayMode,
      throwOnError: true,
      strict: false,
      trust: false,
      maxExpand: 200,
      maxSize: 12,
    });
  } catch {
    html = null;
  }
  if (katexCache.size >= MAX_CACHE_ENTRIES) {
    const oldest = katexCache.keys().next().value;
    if (oldest !== undefined) katexCache.delete(oldest);
  }
  katexCache.set(key, html);
  return html;
}

export function MathText({
  text,
  className,
  emptyFallback = '—',
  allowBareLatex = false,
}: {
  text: string | null | undefined;
  className?: string;
  emptyFallback?: string;
  allowBareLatex?: boolean;
}) {
  const segments = useMemo(() => {
    const input = text ?? '';
    const parsed = parseMathSegments(input);
    if (allowBareLatex && parsed.length === 1 && parsed[0].type === 'text') {
      return parseBareLatex(input) ?? parsed;
    }
    return parsed;
  }, [allowBareLatex, text]);

  if (!text || !text.trim()) {
    return <span className={cn('text-[var(--ink-muted)]', className)}>{emptyFallback}</span>;
  }

  return (
    <span className={cn('math-text whitespace-pre-wrap', className)}>
      {segments.map((seg, i) => {
        if (seg.type === 'text') {
          return <React.Fragment key={i}>{seg.value}</React.Fragment>;
        }
        const html = renderKatexSafe(seg.value, seg.type === 'block');
        if (!html) {
          return (
            <code
              key={i}
              className="rounded bg-[var(--bg-subtle)] px-1 py-0.5 font-mono-data text-[12px] text-[var(--ink-secondary)]"
            >
              {seg.type === 'block' ? `$$${seg.value}$$` : `$${seg.value}$`}
            </code>
          );
        }
        if (seg.type === 'block') {
          return <span key={i} className="block" dangerouslySetInnerHTML={{ __html: html }} />;
        }
        return <span key={i} dangerouslySetInnerHTML={{ __html: html }} />;
      })}
    </span>
  );
}
