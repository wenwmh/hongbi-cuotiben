import { mistakeClusterKey, type MistakeView } from '@hongbi/schema';
import { StaleSessionError } from '@/lib/sessionChanges';

export function isSilentRequestError(err: unknown): boolean {
  if (err instanceof StaleSessionError) return true;
  if (err && typeof err === 'object') {
    const name = (err as { name?: unknown }).name;
    if (name === 'AbortError' || name === 'StaleSessionError') return true;
  }
  return false;
}

export type MistakeSortBy = 'freq' | 'latest';
export const MISTAKE_SORTS: readonly MistakeSortBy[] = ['freq', 'latest'];

export interface MistakeCluster {
  key: string;
  primary: MistakeView;
  members: MistakeView[];
  memberIds: string[];
  /** 涉及失分的独立学生/答卷份数；纯手动单题归集为 0 */
  errorCount: number;
  /** 失分学生姓名列表（去重，按出现顺序） */
  studentNames: string[];
  /** 涉及班级名列表（去重） */
  classNames: string[];
  latestCreatedAt: string;
  bestMatchMeta: MistakeView['matchMeta'];
  hasFigure: boolean;
}

export { normalizeStemFingerprint } from '@hongbi/schema';

export function extractStudentName(m: MistakeView): string | null {
  const label = (m.source?.submissionLabel ?? '').trim();
  if (!label) return null;
  const batchTitle = (m.source?.batchTitle ?? '').trim();
  if (!m.source?.studentId && batchTitle && label === batchTitle) return null;
  return label;
}

function pickPrimaryMistake(members: MistakeView[]): MistakeView {
  return [...members].sort((a, b) => {
    const scoreA = a.matchMeta?.score ?? -1;
    const scoreB = b.matchMeta?.score ?? -1;
    if (scoreA !== scoreB) return scoreB - scoreA;
    const figA = hasMistakeFigure(a) ? 1 : 0;
    const figB = hasMistakeFigure(b) ? 1 : 0;
    if (figA !== figB) return figB - figA;
    const analysisDiff = b.analysisLatex.trim().length - a.analysisLatex.trim().length;
    if (analysisDiff !== 0) return analysisDiff;
    return b.createdAt.localeCompare(a.createdAt);
  })[0];
}

/** 按 paperQuestionId / batchId+题号 / 归一化题干指纹自动归集共性错题，并按高频或最新排序 */
export function clusterMistakes(
  items: readonly MistakeView[],
  sortBy: MistakeSortBy,
  preserveSearchOrder = false,
): MistakeCluster[] {
  const groups = new Map<string, MistakeView[]>();
  const firstOrder = new Map<string, number>();

  items.forEach((m, index) => {
    const key = mistakeClusterKey(m);
    const list = groups.get(key);
    if (list) {
      list.push(m);
    } else {
      groups.set(key, [m]);
      firstOrder.set(key, index);
    }
  });

  const clusters: MistakeCluster[] = [];
  for (const [key, members] of groups.entries()) {
    const primary = pickPrimaryMistake(members);
    const studentKeySet = new Set<string>();
    const studentNames: string[] = [];
    const studentNameSet = new Set<string>();
    const classNames: string[] = [];
    const classNameSet = new Set<string>();
    let latestCreatedAt = members[0].createdAt;
    let bestMatchMeta: MistakeView['matchMeta'] = undefined;
    let hasSourcedMember = false;

    for (const m of members) {
      if (m.createdAt > latestCreatedAt) latestCreatedAt = m.createdAt;
      if (m.matchMeta && (!bestMatchMeta || m.matchMeta.score > bestMatchMeta.score)) {
        bestMatchMeta = m.matchMeta;
      }
      if (m.source) {
        hasSourcedMember = true;
        const sKey = m.source.studentId || m.source.submissionId || m.source.submissionLabel || m.id;
        studentKeySet.add(sKey);
        const sName = extractStudentName(m);
        if (sName && !studentNameSet.has(sName)) {
          studentNameSet.add(sName);
          studentNames.push(sName);
        }
        const cName = (m.source.className ?? '').trim();
        if (cName && !classNameSet.has(cName)) {
          classNameSet.add(cName);
          classNames.push(cName);
        }
      }
    }

    const errorCount = hasSourcedMember
      ? Math.max(studentKeySet.size, 1)
      : members.length > 1
        ? members.length
        : 0;

    clusters.push({
      key,
      primary,
      members,
      memberIds: members.map((m) => m.id),
      errorCount,
      studentNames,
      classNames,
      latestCreatedAt,
      bestMatchMeta,
      hasFigure: members.some((m) => hasMistakeFigure(m)),
    });
  }

  return clusters.sort((a, b) => {
    if (preserveSearchOrder) {
      const scoreA = a.bestMatchMeta?.score ?? -1;
      const scoreB = b.bestMatchMeta?.score ?? -1;
      if (scoreA !== scoreB) return scoreB - scoreA;
      return (firstOrder.get(a.key) ?? 0) - (firstOrder.get(b.key) ?? 0);
    }
    if (sortBy === 'latest') {
      return (
        b.latestCreatedAt.localeCompare(a.latestCreatedAt) ||
        b.errorCount - a.errorCount ||
        (firstOrder.get(a.key) ?? 0) - (firstOrder.get(b.key) ?? 0)
      );
    }
    // 高频优先：先按失分人数降序，再按归集条数降序，再按最新时间降序
    return (
      b.errorCount - a.errorCount ||
      b.members.length - a.members.length ||
      b.latestCreatedAt.localeCompare(a.latestCreatedAt) ||
      (firstOrder.get(a.key) ?? 0) - (firstOrder.get(b.key) ?? 0)
    );
  });
}

export function findClusterByDeepLink(
  clusters: readonly MistakeCluster[],
  urlId: string | null,
  urlMistakeId: string | null,
  urlQuestionResultId: string | null,
): MistakeCluster | null {
  const targetMistakeId = urlId ?? urlMistakeId;
  if (targetMistakeId) {
    const byId = clusters.find((c) => c.members.some((m) => m.id === targetMistakeId));
    if (byId) return byId;
  }
  if (urlQuestionResultId) {
    const byQr = clusters.find((c) =>
      c.members.some(
        (m) =>
          m.questionResultId === urlQuestionResultId ||
          m.source?.questionResultId === urlQuestionResultId,
      ),
    );
    if (byQr) return byQr;
  }
  return null;
}

export function formatClusterStudentsSummary(
  cluster: Pick<MistakeCluster, 'errorCount' | 'studentNames' | 'members'>,
  maxNames = 3,
): string | null {
  if (cluster.errorCount <= 0) return null;
  const hasSourced = cluster.members.some((m) => Boolean(m.source));
  if (!hasSourced) {
    return cluster.members.length > 1 ? `共 ${cluster.members.length} 次归集` : null;
  }
  if (cluster.studentNames.length === 0) {
    return cluster.errorCount >= 2 ? `共 ${cluster.errorCount} 人失分` : null;
  }
  const shown = cluster.studentNames.slice(0, maxNames).join('、');
  const suffix = cluster.studentNames.length > maxNames ? '…' : '';
  return `共 ${cluster.errorCount} 人失分：${shown}${suffix}`;
}

export function hasMistakeFigure(m: Pick<MistakeView, 'figureSvg' | 'figureImageKey'>): boolean {
  return Boolean(m.figureSvg || m.figureImageKey);
}

export function buildMistakeSourceHref(
  mistake: Pick<MistakeView, 'questionResultId' | 'source'>,
): string | null {
  const source = mistake.source;
  if (!source?.batchId || !source?.submissionId) return null;
  const params = new URLSearchParams();
  const resultId = source.questionResultId ?? mistake.questionResultId;
  if (resultId) params.set('resultId', resultId);
  if (source.page && Number.isInteger(source.page) && source.page >= 1) {
    params.set('page', String(source.page));
  }
  const qs = params.toString();
  return `/batches/${encodeURIComponent(source.batchId)}/submissions/${encodeURIComponent(source.submissionId)}${qs ? `?${qs}` : ''}`;
}

export function buildWorksheetMarkdown(
  items: Array<Pick<MistakeView, 'title' | 'stemLatex' | 'studentWrongLatex' | 'analysisLatex'>>,
  includeAnswers: boolean,
  heading = '错题巩固练习卷',
): string {
  const questionBlocks = items.flatMap((m, i) => [
    `## 第 ${i + 1} 题 · ${m.title}`,
    '',
    m.stemLatex,
    '',
    '> 答题留白：',
    '',
    '',
  ]);
  const answerBlocks = includeAnswers
    ? items.flatMap((m, i) => {
        if (!m.studentWrongLatex && !m.analysisLatex) return [];
        return [
          `### 第 ${i + 1} 题 · ${m.title}`,
          '',
          ...(m.studentWrongLatex ? [`- **原错解：** ${m.studentWrongLatex}`] : []),
          ...(m.analysisLatex ? [`- **解析：** ${m.analysisLatex}`] : []),
          '',
        ];
      })
    : [];
  const lines = [
    `# ${heading}（共 ${items.length} 题）`,
    '',
    ...questionBlocks,
    ...(answerBlocks.length > 0
      ? ['---', '', '<div style="page-break-before: always;"></div>', '', '## 参考答案与解析', '', ...answerBlocks]
      : []),
  ];
  return lines.join('\n');
}

export function buildWorksheetTex(
  items: Array<Pick<MistakeView, 'title' | 'stemLatex' | 'studentWrongLatex' | 'analysisLatex'>>,
  includeAnswers: boolean,
  heading = '错题巩固练习卷',
): string {
  const safeHeading = heading.replace(/([#$%&_{}])/g, '\\$1');
  const body = items
    .map((m) => {
      const blocks = [
        `\\item \\textbf{${m.title.replace(/([#$%&_{}])/g, '\\$1')}}\\\\[4pt]`,
        m.stemLatex,
        '\\\\[3.2cm]',
      ];
      return blocks.join('\n');
    })
    .join('\n\n');
  const answerItems = includeAnswers
    ? items
        .map((m, idx) => {
          if (!m.studentWrongLatex && !m.analysisLatex) return '';
          const lines = [
            `\\paragraph{第 ${idx + 1} 题 · ${m.title.replace(/([#$%&_{}])/g, '\\$1')}}`,
          ];
          if (m.studentWrongLatex) lines.push(`\\par \\textbf{原错解：} ${m.studentWrongLatex}`);
          if (m.analysisLatex) lines.push(`\\par \\textbf{解析：} ${m.analysisLatex}`);
          return lines.join('\n');
        })
        .filter(Boolean)
    : [];
  return [
    '\\documentclass[11pt]{article}',
    '\\usepackage[UTF8]{ctex}',
    '\\usepackage{amsmath,amssymb,geometry}',
    '\\geometry{a4paper,margin=2cm}',
    '\\begin{document}',
    `\\section*{${safeHeading}（共 ${items.length} 题）}`,
    '\\begin{enumerate}',
    body,
    '\\end{enumerate}',
    ...(answerItems.length > 0
      ? ['\\clearpage', '\\section*{参考答案与解析}', ...answerItems]
      : []),
    '\\end{document}',
    '',
  ].join('\n');
}
