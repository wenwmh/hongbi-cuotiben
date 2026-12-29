import type { OptionLayout, StructuredOption } from '@hongbi/schema';

export interface NormalizedChoiceOption {
  key: string;
  contentLatex: string;
  figureSvg?: string | null;
  figureImageKey?: string | null;
}

const OPTION_PREFIX_PUNCT_RE = /^\s*(?:\(?([A-H])\)?)\s*[.．、:：)\）]\s*(.*)$/s;
const OPTION_PREFIX_SPACE_RE = /^\s*([A-H])\s+(.+)$/s;
const BARE_OPTION_KEY_RE = /^\s*(?:\(?([A-H])\)?)\s*[.．、:：)\）]?\s*$/;

function normalizeOptionHalfWidth(input: string): string {
  return input
    .replace(/[\uFF21-\uFF28]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xfee0))
    .replace(/[\uFF41-\uFF48]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xfee0).toUpperCase())
    .replace(/（/g, '(')
    .replace(/）/g, ')');
}

function matchLeadingOptionPrefix(raw: string): [string, string] | null {
  // 旧数组元素可能从字面量换行开始，先让前缀匹配器看到选项编号。
  const normalized = normalizeOptionHalfWidth(raw).replace(/^(?:(?:\\r)?\\n\s*)+/, '');
  const punctMatch = normalized.match(OPTION_PREFIX_PUNCT_RE);
  if (punctMatch) {
    return [punctMatch[1].toUpperCase(), punctMatch[2].trim()];
  }
  const spaceMatch = normalized.match(OPTION_PREFIX_SPACE_RE);
  if (spaceMatch) {
    return [spaceMatch[1].toUpperCase(), spaceMatch[2].trim()];
  }
  return null;
}

export function parseOptionLinePrefix(raw: string, fallbackIdx: number): NormalizedChoiceOption {
  return stripLeadingOptionPrefix(raw, fallbackIdx);
}

function stripLeadingOptionPrefix(raw: string, fallbackIdx: number): NormalizedChoiceOption {
  const trimmed = raw.trim();
  const normalizedForBare = normalizeOptionHalfWidth(trimmed);
  const bareMatch = normalizedForBare.match(BARE_OPTION_KEY_RE);
  if (bareMatch) {
    return { key: bareMatch[1].toUpperCase(), contentLatex: '' };
  }
  const matched = matchLeadingOptionPrefix(trimmed);
  if (matched) {
    const [key, firstBody] = matched;
    let body = firstBody;
    // 防止历史数据中出现 "A. A. xxx" / "A. Ａ．xxx" 双重前缀
    const nested = matchLeadingOptionPrefix(body);
    if (nested && nested[0] === key) {
      body = nested[1];
    }
    return { key, contentLatex: body };
  }
  const fallbackKey = String.fromCharCode(65 + Math.min(25, fallbackIdx));
  return { key: fallbackKey, contentLatex: trimmed };
}

export function normalizeDisplayChoiceOptions(params: {
  structuredOptions?: readonly StructuredOption[] | null;
  optionsJson?: readonly string[] | null;
  optionLayout?: OptionLayout | null;
  hasFigure?: boolean;
}): {
  options: NormalizedChoiceOption[];
  layout: 'none' | 'inline-4' | 'grid-2' | 'list';
} {
  const { structuredOptions, optionsJson, optionLayout, hasFigure = false } = params;
  if (optionLayout === 'in_stem_figure') {
    return { options: [], layout: 'none' };
  }

  let normalized: NormalizedChoiceOption[] = [];
  if (structuredOptions && structuredOptions.length > 0) {
    normalized = structuredOptions.map((opt, idx) => {
      const cleanedKey =
        normalizeOptionHalfWidth(opt.key.trim())
          .replace(/^[(\s]+/, '')
          .replace(/[.．、:：)\）]+$/, '')
          .toUpperCase() || String.fromCharCode(65 + idx);
      let body = (opt.contentLatex ?? '').trim();
      const dupMatch = matchLeadingOptionPrefix(body);
      if (dupMatch && dupMatch[0] === cleanedKey) {
        body = dupMatch[1];
      }
      return {
        key: cleanedKey,
        contentLatex: body,
        figureSvg: opt.figureSvg,
        figureImageKey: opt.figureImageKey ?? null,
      };
    });
  } else if (optionsJson && optionsJson.length > 0) {
    normalized = optionsJson
      .map((raw) => raw.trim())
      .filter(Boolean)
      .map((raw, idx) => stripLeadingOptionPrefix(raw, idx));
  }

  if (normalized.length === 0) {
    return { options: [], layout: 'none' };
  }

  // 图内嵌选项防御：若存在配图且所有选项既无正文也无独立选项图（空壳 A/B/C/D），绝不渲染四行空壳
  const hasAnySubstance = normalized.some(
    (opt) =>
      opt.contentLatex.trim().length > 0 ||
      Boolean(opt.figureSvg?.trim()) ||
      Boolean(opt.figureImageKey?.trim()),
  );
  if (!hasAnySubstance && hasFigure) {
    return { options: [], layout: 'none' };
  }

  // 旧题可能带有纯文字选项的列表设置。四幅独立选图至少并排两列。
  if (optionLayout === 'list' && normalized.length === 4 &&
      normalized.every((option) => option.figureSvg?.trim() || option.figureImageKey?.trim())) {
    return { options: normalized, layout: 'grid-2' };
  }
  if (optionLayout === 'inline-4' || optionLayout === 'grid-2' || optionLayout === 'list') {
    return { options: normalized, layout: optionLayout };
  }

  const anyHasFigure = normalized.some(
    (o) => Boolean(o.figureSvg?.trim()) || Boolean(o.figureImageKey?.trim()),
  );
  const maxLen = Math.max(
    ...normalized.map((o) => o.contentLatex.replace(/\\[a-zA-Z]+/g, 'x').replace(/[$\\{}]/g, '').length),
  );
  if (anyHasFigure) {
    return {
      options: normalized,
      layout: normalized.length <= 4 && maxLen <= 12 ? 'inline-4' : 'grid-2',
    };
  }

  if (normalized.length <= 4 && maxLen <= 12) {
    return { options: normalized, layout: 'inline-4' };
  }
  if (normalized.length <= 6 && maxLen <= 28) {
    return { options: normalized, layout: 'grid-2' };
  }
  return { options: normalized, layout: 'list' };
}
