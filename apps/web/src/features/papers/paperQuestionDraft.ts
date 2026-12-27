import type {
  OptionLayout,
  PaperQuestion,
  QuestionPart,
  RubricItem,
} from '@hongbi/schema';
import type { QuestionPatchInput } from '@/lib/api';

export interface NormalizedQuestionDraft {
  no: string;
  kind: PaperQuestion['kind'];
  maxScore: number;
  stemLatex: string;
  optionsJson: string[];
  isGraphicChoiceMode: boolean;
  optionLayout: OptionLayout;
  parts: QuestionPart[];
  answerLatex: string;
  analysisLatex: string;
  figureSvg: string | null;
  figureTikz: string | null;
  figureCaption: string | null;
  figureMode: PaperQuestion['figureMode'];
  editedFigureFields: ReadonlySet<string>;
  knowledgePoints: string[];
  rubric: RubricItem[];
}

export interface QuestionConflictDiffItem {
  field: string;
  label: string;
  remoteSummary: string;
  localSummary: string;
  remoteChangedFromBase: boolean;
}

function sameStringList(a: readonly string[] | undefined, b: readonly string[] | undefined): boolean {
  const left = (a ?? []).map((s) => s.trim()).filter(Boolean);
  const right = (b ?? []).map((s) => s.trim()).filter(Boolean);
  if (left.length !== right.length) return false;
  return left.every((val, i) => val === right[i]);
}

function sameRubric(a: readonly RubricItem[] | undefined, b: readonly RubricItem[] | undefined): boolean {
  const left = a ?? [];
  const right = b ?? [];
  if (left.length !== right.length) return false;
  return left.every((item, i) => {
    const orig = right[i];
    return (
      Boolean(orig) &&
      item.step.trim() === orig.step.trim() &&
      Math.abs(item.points - orig.points) <= 1e-6 &&
      (item.rule ?? '').trim() === (orig.rule ?? '').trim()
    );
  });
}

function sameParts(a: readonly QuestionPart[] | undefined, b: readonly QuestionPart[] | undefined): boolean {
  return JSON.stringify(a ?? []) === JSON.stringify(b ?? []);
}

function normNullableStr(v: string | null | undefined): string | null {
  const trimmed = (v ?? '').trim();
  return trimmed ? trimmed : null;
}

function summarizeText(raw: string | null | undefined, emptyLabel = '（空）'): string {
  const t = (raw ?? '').trim().replace(/\s+/g, ' ');
  if (!t) return emptyLabel;
  return t.length > 72 ? `${t.slice(0, 72)}…` : t;
}

function summarizeStructuredOptions(q: PaperQuestion): string {
  const opts = q.structuredOptions ?? [];
  if (opts.length === 0) return '（无独立选项图）';
  const withFig = opts.filter((o) => Boolean(o.figureImageKey || o.figureSvg));
  return `${opts.length} 项（含配图 ${withFig.length} 项）`;
}

/**
 * 构建仅包含脏字段（实际发生改动）的 PATCH 载荷，并携带 optimistic locking 的 expectedUpdatedAt。
 * - 普通保存绝不把未修改的 ai_generated 参考答案静默提升为 teacher；
 * - 仅当教师实质修改了参考答案文本时才标记 answerSource='teacher'（清空答案时同步重置为 'none'）；
 * - 冲突覆盖提交时始终以本地基线快照 `base` 作为 diff 基线，仅替换 `expectedUpdatedAt`，绝不回滚远端其他未冲突字段。
 */
export function buildDirtyQuestionPatch(
  base: PaperQuestion,
  draft: NormalizedQuestionDraft,
  options?: {
    expectedUpdatedAt?: string | null;
    includeExpectedUpdatedAt?: boolean;
  },
): {
  patch: QuestionPatchInput;
  dirtyFields: string[];
  substantiveStemOrScoreChanged: boolean;
  answerEdited: boolean;
} {
  const patch: QuestionPatchInput = {};
  const dirtyFields: string[] = [];

  const baseNo = base.no.trim();
  if (draft.no !== baseNo) {
    patch.no = draft.no;
    dirtyFields.push('no');
  }

  if (draft.kind !== base.kind) {
    patch.kind = draft.kind;
    dirtyFields.push('kind');
  }

  if (Math.abs(draft.maxScore - base.maxScore) > 1e-6) {
    patch.maxScore = draft.maxScore;
    dirtyFields.push('maxScore');
  }

  if (draft.stemLatex !== base.stemLatex.trim()) {
    patch.stemLatex = draft.stemLatex;
    dirtyFields.push('stemLatex');
  }

  const nextLayout: OptionLayout = draft.kind === 'choice' ? draft.optionLayout : 'auto';
  const baseLayout: OptionLayout = base.optionLayout ?? 'auto';
  const layoutChanged = nextLayout !== baseLayout;
  if (layoutChanged) {
    patch.optionLayout = nextLayout;
    dirtyFields.push('optionLayout');
  }

  if (draft.isGraphicChoiceMode) {
    // 切换进入 in_stem_figure 时无条件清空 optionsJson / structuredOptions，防止远端新增选项导致 400
    if (layoutChanged || (base.optionsJson?.length ?? 0) > 0) {
      patch.optionsJson = [];
      dirtyFields.push('optionsJson');
    }
    if (layoutChanged || (base.structuredOptions?.length ?? 0) > 0) {
      patch.structuredOptions = [];
      dirtyFields.push('structuredOptions');
    }
  } else if (!sameStringList(draft.optionsJson, base.optionsJson)) {
    const baseStruct = base.structuredOptions ?? [];
    const baseHasOptionFigures = baseStruct.some((o) => Boolean(o.figureImageKey || o.figureSvg));
    if (draft.kind === 'choice' && draft.optionsJson.length === 0 && baseHasOptionFigures) {
      // 保留分选项独立配图，仅清空文字标签，避免后端落入清空全部选项图分支
      patch.structuredOptions = baseStruct.map((o) => ({
        ...o,
        contentLatex: '',
      }));
      patch.optionsJson = [];
      dirtyFields.push('structuredOptions', 'optionsJson');
    } else {
      patch.optionsJson = draft.optionsJson;
      dirtyFields.push('optionsJson');
    }
  }

  if (!sameParts(draft.parts, base.parts)) {
    patch.parts = draft.parts;
    dirtyFields.push('parts');
  }

  const answerEdited = draft.answerLatex !== base.answerLatex.trim();
  if (answerEdited) {
    patch.answerLatex = draft.answerLatex;
    dirtyFields.push('answerLatex');
    if (draft.answerLatex) {
      patch.answerSource = 'teacher';
      dirtyFields.push('answerSource');
    } else if ((base.answerSource ?? 'none') !== 'none') {
      patch.answerSource = 'none';
      dirtyFields.push('answerSource');
    }
  }

  if (draft.analysisLatex !== base.analysisLatex.trim()) {
    patch.analysisLatex = draft.analysisLatex;
    dirtyFields.push('analysisLatex');
  }

  if (draft.editedFigureFields.has('figureSvg') && draft.figureSvg !== normNullableStr(base.figureSvg)) {
    patch.figureSvg = draft.figureSvg;
    dirtyFields.push('figureSvg');
  }
  if (draft.editedFigureFields.has('figureTikz') && draft.figureTikz !== normNullableStr(base.figureTikz)) {
    patch.figureTikz = draft.figureTikz;
    dirtyFields.push('figureTikz');
  }
  if (
    draft.editedFigureFields.has('figureCaption') &&
    draft.figureCaption !== normNullableStr(base.figureCaption)
  ) {
    patch.figureCaption = draft.figureCaption;
    dirtyFields.push('figureCaption');
  }
  if (
    draft.editedFigureFields.has('figureMode') &&
    draft.figureMode !== (base.figureMode ?? 'auto')
  ) {
    patch.figureMode = draft.figureMode;
    dirtyFields.push('figureMode');
  }

  if (!sameStringList(draft.knowledgePoints, base.knowledgePoints)) {
    patch.knowledgePoints = draft.knowledgePoints;
    dirtyFields.push('knowledgePoints');
  }

  if (!sameRubric(draft.rubric, base.rubric)) {
    patch.rubric = draft.rubric;
    dirtyFields.push('rubric');
  }

  const expected =
    options?.expectedUpdatedAt !== undefined ? options.expectedUpdatedAt : base.updatedAt;
  if (options?.includeExpectedUpdatedAt !== false && expected && expected.trim()) {
    patch.expectedUpdatedAt = expected.trim();
  }

  const substantiveStemOrScoreChanged =
    dirtyFields.includes('stemLatex') ||
    dirtyFields.includes('maxScore') ||
    dirtyFields.includes('parts') ||
    dirtyFields.includes('rubric');

  return {
    patch,
    dirtyFields,
    substantiveStemOrScoreChanged,
    answerEdited,
  };
}

/**
 * 对比基线快照、本地草稿与远端最新版本，生成并发冲突差异清单（含全部配图与选项布局字段）。
 */
export function computeQuestionConflictDiffs(
  base: PaperQuestion,
  draft: NormalizedQuestionDraft,
  remote: PaperQuestion,
): QuestionConflictDiffItem[] {
  const diffs: QuestionConflictDiffItem[] = [];

  const checkField = (
    field: string,
    label: string,
    localVal: string,
    remoteVal: string,
    sameLocalRemote: boolean,
    sameBaseRemote: boolean,
  ) => {
    if (sameLocalRemote && sameBaseRemote) return;
    diffs.push({
      field,
      label,
      remoteSummary: remoteVal,
      localSummary: localVal,
      remoteChangedFromBase: !sameBaseRemote,
    });
  };

  checkField(
    'no',
    '题号',
    draft.no,
    remote.no.trim(),
    draft.no === remote.no.trim(),
    base.no.trim() === remote.no.trim(),
  );
  checkField(
    'kind',
    '题型',
    draft.kind,
    remote.kind,
    draft.kind === remote.kind,
    base.kind === remote.kind,
  );
  checkField(
    'maxScore',
    '满分',
    `${draft.maxScore} 分`,
    `${remote.maxScore} 分`,
    Math.abs(draft.maxScore - remote.maxScore) <= 1e-6,
    Math.abs(base.maxScore - remote.maxScore) <= 1e-6,
  );
  checkField(
    'stemLatex',
    '题干',
    summarizeText(draft.stemLatex),
    summarizeText(remote.stemLatex),
    draft.stemLatex === remote.stemLatex.trim(),
    base.stemLatex.trim() === remote.stemLatex.trim(),
  );
  checkField(
    'optionLayout',
    '选项布局',
    draft.kind === 'choice' ? draft.optionLayout : 'auto',
    remote.optionLayout ?? 'auto',
    (draft.kind === 'choice' ? draft.optionLayout : 'auto') === (remote.optionLayout ?? 'auto'),
    (base.optionLayout ?? 'auto') === (remote.optionLayout ?? 'auto'),
  );
  checkField(
    'optionsJson',
    '选项',
    summarizeText(draft.optionsJson.join(' / ')),
    summarizeText((remote.optionsJson ?? []).join(' / ')),
    sameStringList(draft.optionsJson, remote.optionsJson),
    sameStringList(base.optionsJson, remote.optionsJson),
  );
  if (JSON.stringify(base.structuredOptions ?? []) !== JSON.stringify(remote.structuredOptions ?? [])) {
    diffs.push({
      field: 'structuredOptions',
      label: '选项配图',
      remoteSummary: summarizeStructuredOptions(remote),
      localSummary: draft.isGraphicChoiceMode ? '（已切换为题干图形选项）' : summarizeStructuredOptions(base),
      remoteChangedFromBase: true,
    });
  }
  checkField(
    'parts',
    '小问结构',
    `${draft.parts.length} 问`,
    `${(remote.parts ?? []).length} 问`,
    sameParts(draft.parts, remote.parts),
    sameParts(base.parts, remote.parts),
  );
  checkField(
    'answerLatex',
    '参考答案',
    summarizeText(draft.answerLatex),
    summarizeText(remote.answerLatex),
    draft.answerLatex === remote.answerLatex.trim(),
    base.answerLatex.trim() === remote.answerLatex.trim(),
  );
  checkField(
    'analysisLatex',
    '解析',
    summarizeText(draft.analysisLatex),
    summarizeText(remote.analysisLatex),
    draft.analysisLatex === remote.analysisLatex.trim(),
    base.analysisLatex.trim() === remote.analysisLatex.trim(),
  );
  checkField(
    'figureSvg',
    '矢量图 SVG',
    draft.figureSvg ? `已编辑 SVG（${draft.figureSvg.length} 字符）` : '（空）',
    normNullableStr(remote.figureSvg) ? `远端 SVG（${normNullableStr(remote.figureSvg)!.length} 字符）` : '（空）',
    draft.figureSvg === normNullableStr(remote.figureSvg),
    normNullableStr(base.figureSvg) === normNullableStr(remote.figureSvg),
  );
  checkField(
    'figureTikz',
    'TikZ 源码',
    summarizeText(draft.figureTikz),
    summarizeText(remote.figureTikz),
    draft.figureTikz === normNullableStr(remote.figureTikz),
    normNullableStr(base.figureTikz) === normNullableStr(remote.figureTikz),
  );
  checkField(
    'figureCaption',
    '配图说明',
    summarizeText(draft.figureCaption),
    summarizeText(remote.figureCaption),
    draft.figureCaption === normNullableStr(remote.figureCaption),
    normNullableStr(base.figureCaption) === normNullableStr(remote.figureCaption),
  );
  checkField(
    'figureMode',
    '配图显示模式',
    draft.figureMode ?? 'auto',
    remote.figureMode ?? 'auto',
    (draft.figureMode ?? 'auto') === (remote.figureMode ?? 'auto'),
    (base.figureMode ?? 'auto') === (remote.figureMode ?? 'auto'),
  );
  checkField(
    'knowledgePoints',
    '知识点',
    summarizeText(draft.knowledgePoints.join(', ')),
    summarizeText((remote.knowledgePoints ?? []).join(', ')),
    sameStringList(draft.knowledgePoints, remote.knowledgePoints),
    sameStringList(base.knowledgePoints, remote.knowledgePoints),
  );
  checkField(
    'rubric',
    '采分点',
    `${draft.rubric.length} 步`,
    `${(remote.rubric ?? []).length} 步`,
    sameRubric(draft.rubric, remote.rubric),
    sameRubric(base.rubric, remote.rubric),
  );
  if ((base.answerSource ?? 'none') !== (remote.answerSource ?? 'none')) {
    diffs.push({
      field: 'answerSource',
      label: '答案来源',
      remoteSummary: remote.answerSource ?? 'none',
      localSummary: base.answerSource ?? 'none',
      remoteChangedFromBase: true,
    });
  }

  return diffs;
}

export function isQuestionVersionConflictError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const status = (err as { status?: number }).status;
  if (status === 412) return true;
  if (status === 409) {
    const data = (err as { data?: unknown }).data;
    if (data && typeof data === 'object' && ('question' in data || 'updatedAt' in data)) {
      return true;
    }
    const msg = String((err as { message?: string }).message ?? '');
    if (/已发生变化|已变更|冲突|版本|updatedAt|stale/i.test(msg)) {
      return true;
    }
  }
  return false;
}

export function extractConflictRemoteQuestion(err: unknown): PaperQuestion | null {
  if (!err || typeof err !== 'object') return null;
  const data = (err as { data?: unknown }).data;
  if (!data || typeof data !== 'object') return null;
  const q = (data as { question?: unknown }).question;
  if (q && typeof q === 'object' && 'id' in q && 'updatedAt' in q) {
    return q as PaperQuestion;
  }
  return null;
}
