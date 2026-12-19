import { normalizeQuestionNo } from '@hongbi/schema';
import type { AnswerRegion, FigureBbox, QuestionResult } from '@hongbi/schema';
import { comparePaperQuestionNos, parseHierarchicalQuestionNo } from './paper.js';

export type RegionAuditCode =
  | 'overlap_same_page'
  | 'order_inversion_same_column'
  | 'tiny_fragment'
  | 'fallback_crowded'
  | 'cross_page_jump';

export interface RegionAuditFinding {
  code: RegionAuditCode;
  message: string;
  relatedQuestionNos?: string[];
}

export interface AuditableQuestionRegions {
  questionNo: string;
  page: number;
  pages?: readonly number[];
  anchorY?: number | null;
  answerRegions?: readonly AnswerRegion[];
  verdict?: QuestionResult['verdict'];
  score?: number | null;
  maxScore?: number;
  status?: QuestionResult['status'];
  aiMeta?: QuestionResult['aiMeta'];
  positionWarning?: string;
}

export interface FallbackNeighborBounds {
  /** 同页其他题目的上界（显式 work 框的 y1，或与回退题的中点分界） */
  topY: number;
  /** 同页其他题目的下界（显式 work 框的 y2，或与回退题的中点分界） */
  bottomY?: number;
}

/**
 * 为省略或非法 answer_regions 的题目按 anchor_y 合成均衡紧凑的回退框：
 * - 入口防御非有限 anchorY；
 * - 以 anchor_y 为中心上下对称展开（消除旧实现 -35/+85 向下偏置）；
 * - 若已知同页下方邻题上界（含紧邻紧凑填空行），下界严格夹紧于下一题上界之上，绝不吞入下一题题干；
 * - 若已知同页上方邻题下界，上界适当避让；
 * - 标记 source: 'anchor_fallback' 供护栏与前端识别低置信度估算框。
 */
export function synthesizeClampedAnchorRegion(params: {
  page: number;
  anchorY: number;
  isCompactObjective: boolean;
  neighbors?: readonly FallbackNeighborBounds[];
}): AnswerRegion {
  const { page, anchorY, isCompactObjective, neighbors = [] } = params;
  const safeAnchor = Number.isFinite(anchorY) ? Math.max(0, Math.min(1000, anchorY)) : 500;
  const halfSpan = isCompactObjective ? 36 : 52;
  const minHeight = 24;
  const hardMinHeight = 16;

  let y1 = Math.max(0, Math.round(safeAnchor - halfSpan));
  let y2 = Math.min(1000, Math.round(safeAnchor + halfSpan));
  if (y2 - y1 < minHeight) {
    if (y1 === 0) {
      y2 = Math.min(1000, minHeight);
    } else if (y2 === 1000) {
      y1 = Math.max(0, 1000 - minHeight);
    } else {
      y2 = Math.min(1000, y1 + minHeight);
    }
  }

  // 夹紧下界：绝不越过同页下方最近邻题的上界（收紧阈值至 +2 覆盖紧凑填空行）
  let nearestLowerTop = Number.POSITIVE_INFINITY;
  for (const nb of neighbors) {
    if (!Number.isFinite(nb.topY)) continue;
    if (nb.topY > safeAnchor + 2 && nb.topY < nearestLowerTop) {
      nearestLowerTop = nb.topY;
    }
  }
  if (Number.isFinite(nearestLowerTop)) {
    const gap = nearestLowerTop - safeAnchor >= 10 ? 4 : 2;
    const maxAllowedY2 = Math.max(hardMinHeight, Math.round(nearestLowerTop - gap));
    if (y2 > maxAllowedY2) {
      y2 = maxAllowedY2;
      if (y2 - y1 < minHeight) {
        y1 = Math.max(0, Math.min(y1, y2 - minHeight));
      }
    }
  }

  // 适度避让同页上方最近邻题的下界
  let nearestUpperBottom = Number.NEGATIVE_INFINITY;
  for (const nb of neighbors) {
    if (nb.bottomY === undefined || !Number.isFinite(nb.bottomY)) continue;
    if (nb.bottomY < safeAnchor - 2 && nb.bottomY > nearestUpperBottom) {
      nearestUpperBottom = nb.bottomY;
    }
  }
  if (Number.isFinite(nearestUpperBottom)) {
    const gap = safeAnchor - nearestUpperBottom >= 10 ? 4 : 2;
    const minSuggestedY1 = Math.round(nearestUpperBottom + gap);
    if (minSuggestedY1 > y1 && y2 - minSuggestedY1 >= hardMinHeight) {
      y1 = minSuggestedY1;
    }
  }

  // 最终保障合法 figureBbox（y2 > y1 + 10）
  y1 = Math.max(0, Math.min(1000 - hardMinHeight, Math.round(y1)));
  y2 = Math.min(1000, Math.max(y1 + hardMinHeight, Math.round(y2)));
  if (y2 > 1000) {
    y2 = 1000;
    y1 = Math.max(0, y2 - hardMinHeight);
  }

  return {
    page,
    bbox: [40, y1, 960, y2],
    kind: 'work',
    source: 'anchor_fallback',
  };
}

/** 检测同页显式 work 框是否呈明显左右双栏分布 */
export function isTwoColumnPageLayout(boxes: readonly FigureBbox[]): boolean {
  let hasLeft = false;
  let hasRight = false;
  for (const b of boxes) {
    const w = bboxWidth(b);
    const cx = bboxCenterX(b);
    if (w < 550 && cx < 450) hasLeft = true;
    if (w < 550 && cx > 550) hasRight = true;
    if (hasLeft && hasRight) return true;
  }
  return false;
}

function bboxWidth(b: FigureBbox): number {
  return Math.max(0, b[2] - b[0]);
}

function bboxHeight(b: FigureBbox): number {
  return Math.max(0, b[3] - b[1]);
}

function bboxArea(b: FigureBbox): number {
  return bboxWidth(b) * bboxHeight(b);
}

function bboxCenterY(b: FigureBbox): number {
  return (b[1] + b[3]) / 2;
}

function bboxCenterX(b: FigureBbox): number {
  return (b[0] + b[2]) / 2;
}

export function computeBboxOverlapMetrics(a: FigureBbox, b: FigureBbox): {
  iou: number;
  containment: number;
  intersectionArea: number;
} {
  const interW = Math.max(0, Math.min(a[2], b[2]) - Math.max(a[0], b[0]));
  const interH = Math.max(0, Math.min(a[3], b[3]) - Math.max(a[1], b[1]));
  const intersectionArea = interW * interH;
  if (intersectionArea <= 0) {
    return { iou: 0, containment: 0, intersectionArea: 0 };
  }
  const areaA = bboxArea(a);
  const areaB = bboxArea(b);
  const unionArea = areaA + areaB - intersectionArea;
  const minArea = Math.min(areaA, areaB);
  return {
    iou: unionArea > 0 ? intersectionArea / unionArea : 0,
    containment: minArea > 0 ? intersectionArea / minArea : 0,
    intersectionArea,
  };
}

/**
 * 水平同栏判定：
 * - 两个通栏宽框（w >= 550）视为同栏；
 * - 明确分属左右半页的窄框（cx < 450 vs cx > 550 且各自 w < 550）强制判定为异栏；
 * - 其余结合 X 轴 IoU >= 0.3 或（较小框覆盖率 >= 0.5 且中心距 <= 220），防止双栏数学卷误报。
 */
export function areRegionsInSameColumn(a: FigureBbox, b: FigureBbox): boolean {
  const wA = bboxWidth(a);
  const wB = bboxWidth(b);
  if (wA >= 550 && wB >= 550) return true;
  const cxA = bboxCenterX(a);
  const cxB = bboxCenterX(b);
  if (wA < 550 && wB < 550 && ((cxA < 450 && cxB > 550) || (cxB < 450 && cxA > 550))) {
    return false;
  }
  const xOverlap = Math.max(0, Math.min(a[2], b[2]) - Math.max(a[0], b[0]));
  if (xOverlap <= 0) return false;
  const xUnion = Math.max(a[2], b[2]) - Math.min(a[0], b[0]);
  const xIoU = xUnion > 0 ? xOverlap / xUnion : 0;
  if (xIoU >= 0.3) return true;
  const minW = Math.min(wA, wB);
  const xRatio = minW > 0 ? xOverlap / minW : 0;
  return xRatio >= 0.5 && Math.abs(cxA - cxB) <= 220;
}

function isTinyFragmentBbox(b: FigureBbox): boolean {
  const w = bboxWidth(b);
  const h = bboxHeight(b);
  const area = w * h;
  return w < 45 || h < 18 || area < 1600;
}

function unionBboxes(boxes: readonly FigureBbox[]): FigureBbox {
  let x1 = boxes[0][0];
  let y1 = boxes[0][1];
  let x2 = boxes[0][2];
  let y2 = boxes[0][3];
  for (let i = 1; i < boxes.length; i++) {
    x1 = Math.min(x1, boxes[i][0]);
    y1 = Math.min(y1, boxes[i][1]);
    x2 = Math.max(x2, boxes[i][2]);
    y2 = Math.max(y2, boxes[i][3]);
  }
  return [x1, y1, x2, y2];
}

interface ColumnCluster {
  bbox: FigureBbox;
  allFallback: boolean;
}

/**
 * 将同一道题在同页的多个 work 框按水平栏位聚类：
 * 仅合并同栏框，严禁把跨左/右两栏续写的两块框盲目 union 成通栏大框导致假阳性倒序告警。
 */
function buildColumnClusters(regs: readonly AnswerRegion[]): ColumnCluster[] {
  const clusters: Array<{ boxes: FigureBbox[]; allFallback: boolean }> = [];
  for (const reg of regs) {
    const isFallback = reg.source === 'anchor_fallback';
    const match = clusters.find((c) => {
      const rep = unionBboxes(c.boxes);
      if (isFallback !== c.allFallback && (bboxWidth(rep) < 550 || bboxWidth(reg.bbox) < 550)) {
        return false;
      }
      return areRegionsInSameColumn(rep, reg.bbox);
    });
    if (match) {
      match.boxes.push(reg.bbox);
      match.allFallback = match.allFallback && isFallback;
    } else {
      clusters.push({ boxes: [reg.bbox], allFallback: isFallback });
    }
  }
  return clusters.map((c) => ({
    bbox: unionBboxes(c.boxes),
    allFallback: c.allFallback,
  }));
}

interface ParsedSectionQuestionNum {
  section: string;
  mainNum: number;
  parentKey: string;
}

const SIMPLE_CN_DIGITS: Record<string, number> = {
  零: 0,
  〇: 0,
  一: 1,
  二: 2,
  三: 3,
  四: 4,
  五: 5,
  六: 6,
  七: 7,
  八: 8,
  九: 9,
};

function parseSimpleChineseNumber(raw: string): number | null {
  if (!raw || !/^[零〇一二三四五六七八九十百]+$/u.test(raw)) return null;
  if (raw === '十') return 10;
  let total = 0;
  let current = 0;
  for (const ch of raw) {
    if (ch === '百') {
      total += (current || 1) * 100;
      current = 0;
    } else if (ch === '十') {
      total += (current || 1) * 10;
      current = 0;
    } else if (ch in SIMPLE_CN_DIGITS) {
      current = SIMPLE_CN_DIGITS[ch];
    } else {
      return null;
    }
  }
  const result = total + current;
  return result >= 1 ? result : null;
}

function parseNumericSequenceInfo(questionNo: string): ParsedSectionQuestionNum | null {
  const parsed = parseHierarchicalQuestionNo(questionNo);
  const parent = parsed.parentNo.trim().replace(/[.．、:：]+$/u, '').trim();
  if (!parent) return null;
  const secMatch = parent.match(/^([零〇一二三四五六七八九十百]+、)?(\d+)$/u);
  if (secMatch) {
    const mainNum = Number(secMatch[2]);
    if (!Number.isInteger(mainNum) || mainNum <= 0) return null;
    return {
      section: secMatch[1] ?? '',
      mainNum,
      parentKey: normalizeQuestionNo(parent),
    };
  }
  const cnNum = parseSimpleChineseNumber(parent);
  if (cnNum !== null) {
    return {
      section: '__cn__',
      mainNum: cnNum,
      parentKey: normalizeQuestionNo(parent),
    };
  }
  return null;
}

function addFinding(
  map: Map<string, RegionAuditFinding[]>,
  questionKey: string,
  finding: RegionAuditFinding,
) {
  const list = map.get(questionKey) ?? [];
  if (!list.some((f) => f.code === finding.code && f.message === finding.message)) {
    list.push(finding);
    map.set(questionKey, list);
  }
}

/**
 * 纯函数同页/跨页作答坐标异常检测护栏：
 * - 只检出高置信度定位异常，绝不修改评分、对错判定或评语结论；
 * - 严格按水平分栏隔离（含跳过 anchor_fallback 与单栏窄框间误报、多框分栏聚类），确保左右双栏试卷零误报；
 * - 同大题拆分小问（如 19(1) 与 19(2)）豁免公共框重叠告警，避免误报。
 */
export function auditSubmissionAnswerRegions<T extends AuditableQuestionRegions>(
  rows: readonly T[],
): Map<string, RegionAuditFinding[]> {
  const findings = new Map<string, RegionAuditFinding[]>();
  if (rows.length === 0) return findings;

  interface IndexedRow {
    row: T;
    key: string;
    parentKey: string;
    seq: ParsedSectionQuestionNum | null;
    workRegions: AnswerRegion[];
  }

  const indexed: IndexedRow[] = rows.map((row) => {
    const key = normalizeQuestionNo(row.questionNo);
    const parsed = parseHierarchicalQuestionNo(row.questionNo);
    const seq = parseNumericSequenceInfo(row.questionNo);
    const workRegions = (row.answerRegions ?? []).filter((r) => r.kind !== 'annotated_figure');
    return {
      row,
      key,
      parentKey: seq?.parentKey ?? parsed.normalizedParentNo,
      seq,
      workRegions,
    };
  });

  // 按页聚合主 work 区域（分栏聚类，避免跨栏续写被 union 成通栏框）
  const byPage = new Map<
    number,
    Array<{
      item: IndexedRow;
      boxes: FigureBbox[];
      clusters: ColumnCluster[];
      allFallback: boolean;
    }>
  >();

  for (const item of indexed) {
    const pageMap = new Map<number, AnswerRegion[]>();
    for (const reg of item.workRegions) {
      const list = pageMap.get(reg.page) ?? [];
      list.push(reg);
      pageMap.set(reg.page, list);
    }
    for (const [pageNum, regs] of pageMap) {
      const boxes = regs.map((r) => r.bbox);
      const list = byPage.get(pageNum) ?? [];
      list.push({
        item,
        boxes,
        clusters: buildColumnClusters(regs),
        allFallback: regs.every((r) => r.source === 'anchor_fallback'),
      });
      byPage.set(pageNum, list);
    }
  }

  // 规则 1：同页异题主 work 框高度重叠（IoU > 0.5 或较小框包含比例 > 0.7）
  for (const [pageNum, entries] of byPage) {
    for (let i = 0; i < entries.length; i++) {
      for (let j = i + 1; j < entries.length; j++) {
        const a = entries[i];
        const b = entries[j];
        if (a.item.key === b.item.key) continue;
        // 同一大题下的扁平小问允许共享公共区域
        if (a.item.parentKey === b.item.parentKey) continue;

        let overlapped = false;
        for (const boxA of a.boxes) {
          for (const boxB of b.boxes) {
            const { iou, containment } = computeBboxOverlapMetrics(boxA, boxB);
            if (iou > 0.5 || containment > 0.7) {
              overlapped = true;
              break;
            }
          }
          if (overlapped) break;
        }
        if (overlapped) {
          addFinding(findings, a.item.key, {
            code: 'overlap_same_page',
            message: `与第 ${b.item.row.questionNo} 题在第 ${pageNum} 页作答框高度重叠，切片可能包含邻题内容`,
            relatedQuestionNos: [b.item.row.questionNo],
          });
          addFinding(findings, b.item.key, {
            code: 'overlap_same_page',
            message: `与第 ${a.item.row.questionNo} 题在第 ${pageNum} 页作答框高度重叠，切片可能包含邻题内容`,
            relatedQuestionNos: [a.item.row.questionNo],
          });
        }
      }
    }

    // 规则 2：同页同栏连续题号明显纵向逆序（按栏位聚类对比，并跳过 anchor_fallback 与窄单栏框间校验）
    const orderedEntries = entries
      .filter((e) => e.item.seq !== null)
      .sort((a, b) => comparePaperQuestionNos(a.item.row.questionNo, b.item.row.questionNo));

    for (let i = 0; i < orderedEntries.length; i++) {
      for (let j = i + 1; j < orderedEntries.length; j++) {
        const earlier = orderedEntries[i];
        const later = orderedEntries[j];
        if (earlier.item.seq!.section !== later.item.seq!.section) continue;
        if (earlier.item.parentKey === later.item.parentKey) continue;

        let inverted = false;
        for (const cA of earlier.clusters) {
          for (const cB of later.clusters) {
            // 回退框不含真实 X 栏位信息：跳过回退框与单栏窄框（w < 550）之间的倒序校验，防双栏误报
            if (
              (cA.allFallback && bboxWidth(cB.bbox) < 550) ||
              (cB.allFallback && bboxWidth(cA.bbox) < 550)
            ) {
              continue;
            }
            if (!areRegionsInSameColumn(cA.bbox, cB.bbox)) continue;

            const cyEarlier = bboxCenterY(cA.bbox);
            const cyLater = bboxCenterY(cB.bbox);
            const topEarlier = cA.bbox[1];
            const topLater = cB.bbox[1];
            if (cyEarlier > cyLater + 25 && topEarlier > topLater + 20) {
              inverted = true;
              break;
            }
          }
          if (inverted) break;
        }

        if (inverted) {
          addFinding(findings, earlier.item.key, {
            code: 'order_inversion_same_column',
            message: `第 ${pageNum} 页同栏题位位于第 ${later.item.row.questionNo} 题下方（纵向倒序），疑似串题或错框`,
            relatedQuestionNos: [later.item.row.questionNo],
          });
          addFinding(findings, later.item.key, {
            code: 'order_inversion_same_column',
            message: `第 ${pageNum} 页同栏题位位于第 ${earlier.item.row.questionNo} 题上方（纵向倒序），疑似串题或错框`,
            relatedQuestionNos: [earlier.item.row.questionNo],
          });
        }
      }
    }

    // 规则 3b：同页多个回退估算框相互挤占
    const fallbackEntries = entries.filter((e) => e.allFallback && e.clusters.length > 0);
    if (fallbackEntries.length >= 2) {
      for (let i = 0; i < fallbackEntries.length; i++) {
        for (let j = i + 1; j < fallbackEntries.length; j++) {
          const a = fallbackEntries[i];
          const b = fallbackEntries[j];
          if (a.item.parentKey === b.item.parentKey) continue;
          const boxA = a.clusters[0].bbox;
          const boxB = b.clusters[0].bbox;
          const verticalGap = Math.max(boxA[1], boxB[1]) - Math.min(boxA[3], boxB[3]);
          if (verticalGap <= 8) {
            addFinding(findings, a.item.key, {
              code: 'fallback_crowded',
              message: `第 ${pageNum} 页多题由题位纵坐标估算切片且与第 ${b.item.row.questionNo} 题紧邻，建议核对原卷或重框`,
              relatedQuestionNos: [b.item.row.questionNo],
            });
            addFinding(findings, b.item.key, {
              code: 'fallback_crowded',
              message: `第 ${pageNum} 页多题由题位纵坐标估算切片且与第 ${a.item.row.questionNo} 题紧邻，建议核对原卷或重框`,
              relatedQuestionNos: [a.item.row.questionNo],
            });
          }
        }
      }
    }
  }

  // 规则 3a：异常极小碎片框（仅当该题全部 work 框均异常极小时触发）
  for (const item of indexed) {
    if (item.workRegions.length === 0) continue;
    if (item.workRegions.every((r) => isTinyFragmentBbox(r.bbox))) {
      addFinding(findings, item.key, {
        code: 'tiny_fragment',
        message: `第 ${item.workRegions[0].page} 页作答框区域过小，可能仅裁到残缺片段或漏掉题号与笔迹`,
      });
    }
  }

  // 规则 4：跨页页号明显倒挂/孤立跳页异常（排除多页续答与未定位漏题）
  const singlePageBySection = new Map<
    string,
    Array<{ item: IndexedRow; mainNum: number; page: number }>
  >();

  for (const item of indexed) {
    if (!item.seq) continue;
    const explicitPages = new Set<number>();
    if (item.row.pages && item.row.pages.length > 0) {
      for (const p of item.row.pages) {
        if (Number.isInteger(p) && p >= 1) explicitPages.add(p);
      }
    }
    for (const reg of item.row.answerRegions ?? []) {
      if (Number.isInteger(reg.page) && reg.page >= 1) explicitPages.add(reg.page);
    }
    // 未定位的漏判题（pages 为空且无区域/无锚点）跳过
    if (
      explicitPages.size === 0 &&
      item.row.anchorY == null &&
      (!item.row.answerRegions || item.row.answerRegions.length === 0)
    ) {
      continue;
    }
    if (explicitPages.size === 0 && Number.isInteger(item.row.page) && item.row.page >= 1) {
      explicitPages.add(item.row.page);
    }
    // 排除多页续答
    if (explicitPages.size !== 1) continue;
    const onlyPage = [...explicitPages][0];
    const list = singlePageBySection.get(item.seq.section) ?? [];
    list.push({ item, mainNum: item.seq.mainNum, page: onlyPage });
    singlePageBySection.set(item.seq.section, list);
  }

  for (const sectionList of singlePageBySection.values()) {
    // 按主题号去重聚合（若同主题号的多个小问跨页则忽略该主题号）
    const byMainNum = new Map<number, Array<{ item: IndexedRow; page: number }>>();
    for (const entry of sectionList) {
      const grp = byMainNum.get(entry.mainNum) ?? [];
      grp.push({ item: entry.item, page: entry.page });
      byMainNum.set(entry.mainNum, grp);
    }
    const seqNodes = [...byMainNum.entries()]
      .sort((a, b) => a[0] - b[0])
      .flatMap(([mainNum, grp]) => {
        const distinctPages = new Set(grp.map((g) => g.page));
        if (distinctPages.size !== 1) return [];
        return [{ mainNum, page: grp[0].page, items: grp.map((g) => g.item) }];
      });

    if (seqNodes.length < 3) continue;

    for (let i = 1; i < seqNodes.length - 1; i++) {
      const prev = seqNodes[i - 1];
      const curr = seqNodes[i];
      const next = seqNodes[i + 1];
      if (curr.mainNum - prev.mainNum > 3 || next.mainNum - curr.mainNum > 3) continue;
      if (prev.page <= next.page && (curr.page < prev.page || curr.page > next.page)) {
        const prevLabel = prev.items[0].row.questionNo;
        const nextLabel = next.items[0].row.questionNo;
        for (const it of curr.items) {
          addFinding(findings, it.key, {
            code: 'cross_page_jump',
            message: `本题标注在第 ${curr.page} 页，但相邻题（第 ${prevLabel} 题 P${prev.page}、第 ${nextLabel} 题 P${next.page}）页序不一致，页码疑似错位`,
            relatedQuestionNos: [prevLabel, nextLabel],
          });
        }
      }
    }

    // 首题孤立大幅前跳（如 Q1=P4, Q2=P1, Q3=P1）
    const first = seqNodes[0];
    const second = seqNodes[1];
    const third = seqNodes[2];
    if (
      second.mainNum - first.mainNum <= 2 &&
      third.mainNum - second.mainNum <= 2 &&
      second.page <= third.page &&
      first.page > second.page + 1 &&
      first.page > third.page
    ) {
      for (const it of first.items) {
        addFinding(findings, it.key, {
          code: 'cross_page_jump',
          message: `本题标注在第 ${first.page} 页，明显晚于紧邻后续题（第 ${second.items[0].row.questionNo} 题 P${second.page}），页码疑似错位`,
          relatedQuestionNos: [second.items[0].row.questionNo],
        });
      }
    }

    // 末题孤立大幅倒跳（如 Q19=P4, Q20=P4, Q21=P1）
    const last = seqNodes[seqNodes.length - 1];
    const prevLast = seqNodes[seqNodes.length - 2];
    const prevPrevLast = seqNodes[seqNodes.length - 3];
    if (
      last.mainNum - prevLast.mainNum <= 2 &&
      prevLast.mainNum - prevPrevLast.mainNum <= 2 &&
      prevPrevLast.page <= prevLast.page &&
      last.page < prevLast.page - 1 &&
      last.page < prevPrevLast.page
    ) {
      for (const it of last.items) {
        addFinding(findings, it.key, {
          code: 'cross_page_jump',
          message: `本题标注在第 ${last.page} 页，明显早于前序题（第 ${prevLast.items[0].row.questionNo} 题 P${prevLast.page}），页码疑似错位`,
          relatedQuestionNos: [prevLast.items[0].row.questionNo],
        });
      }
    }
  }

  return findings;
}

export function formatPositionWarning(list: readonly RegionAuditFinding[]): string {
  const uniqueMsgs = [...new Set(list.map((f) => f.message.trim()).filter(Boolean))];
  const joined = uniqueMsgs.slice(0, 2).join('；');
  return joined.length > 380 ? `${joined.slice(0, 377)}…` : joined;
}

/**
 * 将护栏告警无损附加到批改结果上：
 * - 绝不改动 score / maxScore / verdict / status / errorTag / comment；
 * - 将告警写入 positionWarning、命中的 answerRegions[].warning 与 aiMeta.positionWarning（零 DB 迁移）。
 */
export function applyAnswerRegionGuardrails<T extends AuditableQuestionRegions>(
  rows: readonly T[],
): T[] {
  const findingsMap = auditSubmissionAnswerRegions(rows);
  if (findingsMap.size === 0) return [...rows];

  return rows.map((row) => {
    const key = normalizeQuestionNo(row.questionNo);
    const list = findingsMap.get(key);
    if (!list || list.length === 0) return row;

    const warning = formatPositionWarning(list);
    const nextRegions = row.answerRegions?.length
      ? row.answerRegions.map((reg, idx) =>
          idx === 0 || reg.kind === 'work'
            ? { ...reg, warning }
            : reg,
        )
      : row.answerRegions;
    const nextAiMeta = row.aiMeta ? { ...row.aiMeta, positionWarning: warning } : row.aiMeta;

    return {
      ...row,
      positionWarning: warning,
      ...(nextRegions ? { answerRegions: nextRegions } : {}),
      ...(nextAiMeta !== undefined ? { aiMeta: nextAiMeta } : {}),
    };
  });
}
