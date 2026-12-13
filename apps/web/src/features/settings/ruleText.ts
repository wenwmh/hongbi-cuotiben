// 旧预设和它的个人副本在正文里带有识别字段。仅翻译已知片段，保留教师自行写入的要求。
const presetPhrases = new Map<string, string>([
  // textarea 统一使用 LF，旧副本可能保留了 CRLF。
  ['\r\n', '\n'],
  ['\r', '\n'],
  ['调用 crop_and_zoom 放大核实', '放大核实'],
  ['标注 needs_review 供教师人工一眼确认', '标记为待教师复核'],
  ['（stemLatex 仅填公共条件，各小问依次放入 parts 数组）', '（仅保留一份公共条件，各小问按原顺序排列）'],
  ['将 optionLayout 设为 in_stem_figure 且 optionsJson 置为空数组 []', '保留图中选项，不再重复转录'],
  ['精准匹配并标 answerSource 为 official', '逐题匹配并注明来自原卷'],
  [
    '填入 answerLatex、analysisLatex 与解答题 rubric，并标 answerSource 为 ai_generated',
    '给出答案、解析与解答题采分点，并注明为拟答',
  ],
  [
    '按图形类别分流程序化矢量绘图与高清原图保底：准确标注 figureKind（none / geometry / function_plot / chart / circuit / illustration）',
    '按类别保留试卷配图，注明图形类型',
  ],
  [
    '优先输出精确声明式 diagramSpec 交由矢量引擎编译为干净无手写污染的 SVG+TikZ，同时标出紧贴原图区域的 figure_bbox 与 figure_page 作为高清原图保底',
    '优先重绘清晰图形，去除手写痕迹，并标明原图位置与页码，保留高清原图',
  ],
  ['实物/艺术插图（illustration）', '实物或艺术插图'],
]);

const phrasePattern = new RegExp(
  Array.from(presetPhrases.keys(), (phrase) => phrase.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|'),
  'g',
);

interface RuleDraft {
  text: string;
  spans: { start: number; end: number; original: string }[];
  beforeRemoval?: RuleDraft;
}

export function createRuleDraft(body: string): RuleDraft {
  const spans: RuleDraft['spans'] = [];
  let offset = 0;
  const text = body.replace(phrasePattern, (original, index) => {
    const readable = presetPhrases.get(original)!;
    const start = index + offset;
    spans.push({ start, end: start + readable.length, original });
    offset += readable.length - original.length;
    return readable;
  });
  return { text, spans };
}

export function ruleText(body: string) {
  return createRuleDraft(body).text;
}

// 每次输入只影响一段连续文字。用输入后的光标区分相邻同文的插入、删除位置。
export function editRuleDraft(
  draft: RuleDraft,
  text: string,
  caret: number,
  input?: Pick<InputEvent, 'data' | 'inputType'>,
): RuleDraft {
  // 仅浏览器撤销能恢复已解除的映射。普通输入即使逐字相同也保留教师的文字。
  if (input?.inputType === 'historyUndo') {
    for (let snapshot = draft.beforeRemoval; snapshot; snapshot = snapshot.beforeRemoval) {
      if (snapshot.text === text) return snapshot;
    }
  }
  if (!draft.spans.length) return { ...draft, text };
  const previous = draft.text;
  const delta = text.length - previous.length;
  // 局部选中替换时，新输入可能与旧片段有相同的开头或结尾。整框赋值则比较前后文本。
  const inserted = input?.data;
  const replacement =
    inserted && inserted !== text && text.slice(caret - inserted.length, caret) === inserted;
  const prefixLimit = caret - (replacement ? inserted.length : Math.max(delta, 0));
  const suffixLimit = replacement ? caret : 0;
  let start = 0;
  while (start < prefixLimit && previous[start] === text[start]) start++;
  let end = previous.length;
  while (
    end > start &&
    end + delta > Math.max(start, suffixLimit) &&
    previous[end - 1] === text[end + delta - 1]
  )
    end--;

  const spans: RuleDraft['spans'] = [];
  for (const span of draft.spans) {
    if (span.end <= start) spans.push(span);
    else if (span.start >= end) spans.push({ ...span, start: span.start + delta, end: span.end + delta });
  }
  return { text, spans, beforeRemoval: spans.length < draft.spans.length ? draft : draft.beforeRemoval };
}

export function ruleBody({ text, spans }: RuleDraft) {
  let body = '';
  let cursor = 0;
  for (const span of spans) {
    body += text.slice(cursor, span.start) + span.original;
    cursor = span.end;
  }
  return body + text.slice(cursor);
}
