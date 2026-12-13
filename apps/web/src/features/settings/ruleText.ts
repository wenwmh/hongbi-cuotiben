// 旧预设和它的个人副本在正文里带有识别字段。仅翻译已知片段，保留教师自行写入的要求。
const presetPhrases = [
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
] as const;

export function ruleText(body: string) {
  for (const [technical, readable] of presetPhrases) body = body.replaceAll(technical, readable);
  return body;
}

// 重命名或补充要求时，保留原文中未改动的预设片段。
export function ruleBody(text: string, original?: string) {
  if (!original) return text;
  if (text === ruleText(original)) return original;
  for (const [technical, readable] of presetPhrases) {
    if (original.includes(technical) && !original.includes(readable)) {
      text = text.replace(readable, technical);
    }
  }
  return text;
}
