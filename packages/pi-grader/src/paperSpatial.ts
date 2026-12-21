import type { FigureBbox, SpatialVerificationStatus } from '@hongbi/schema';
export * from './paperPageValidation.js';

export function bboxArea(box: FigureBbox): number {
  return Math.max(0, box[2] - box[0]) * Math.max(0, box[3] - box[1]);
}

export function isDegenerateFigureBbox(box: FigureBbox): boolean {
  const w = box[2] - box[0];
  const h = box[3] - box[1];
  if (w < 25 || h < 25 || w * h < 1500) return true;
  if (w > 960 && h > 940) return true;
  return false;
}

export function bboxOverlapMetrics(a: FigureBbox, b: FigureBbox): { iou: number; minOverlapRatio: number } {
  const ix1 = Math.max(a[0], b[0]);
  const iy1 = Math.max(a[1], b[1]);
  const ix2 = Math.min(a[2], b[2]);
  const iy2 = Math.min(a[3], b[3]);
  const inter = Math.max(0, ix2 - ix1) * Math.max(0, iy2 - iy1);
  if (inter <= 0) return { iou: 0, minOverlapRatio: 0 };
  const areaA = bboxArea(a);
  const areaB = bboxArea(b);
  const union = areaA + areaB - inter;
  const minArea = Math.min(areaA, areaB);
  return {
    iou: union > 0 ? inter / union : 0,
    minOverlapRatio: minArea > 0 ? inter / minArea : 0,
  };
}

export interface FigureCandidateLike {
  stemLatex: string;
  stemPage?: number | null;
  figureBbox?: FigureBbox | null;
  figurePage?: number | null;
  rawReportedFigurePage?: number | null;
  figureVerificationStatus?: SpatialVerificationStatus;
  figureVerificationNote?: string;
}

/**
 * Selects the cleaner, page-coherent figure across overlapping sliding windows rather than blindly
 * sticking to an earlier window's potentially degenerate or mis-paged box.
 */
export function selectBetterQuestionFigure(
  existing: FigureCandidateLike,
  incoming: FigureCandidateLike,
): {
  stemPage: number | null;
  figureBbox: FigureBbox | null;
  figurePage: number | null;
  rawReportedFigurePage: number | null;
} {
  const stemPage =
    existing.stemPage != null && incoming.stemPage != null
      ? Math.min(existing.stemPage, incoming.stemPage)
      : (existing.stemPage ?? incoming.stemPage ?? null);
  const pick = (src: FigureCandidateLike) => ({
    stemPage,
    figureBbox: src.figureBbox ?? null,
    figurePage: src.figurePage ?? null,
    rawReportedFigurePage: src.rawReportedFigurePage ?? src.figurePage ?? null,
  });

  if (!existing.figureBbox && !incoming.figureBbox) {
    return {
      stemPage,
      figureBbox: null,
      figurePage: null,
      rawReportedFigurePage: existing.rawReportedFigurePage ?? incoming.rawReportedFigurePage ?? null,
    };
  }
  if (!existing.figureBbox) return pick(incoming);
  if (!incoming.figureBbox) return pick(existing);

  const isCoherent = (figPage: number | null | undefined): boolean =>
    figPage != null && (stemPage === null || figPage >= stemPage);
  const exCoherent = isCoherent(existing.figurePage);
  const inCoherent = isCoherent(incoming.figurePage);
  if (inCoherent !== exCoherent) return pick(inCoherent ? incoming : existing);

  const exDeg = isDegenerateFigureBbox(existing.figureBbox);
  const inDeg = isDegenerateFigureBbox(incoming.figureBbox);
  if (exDeg !== inDeg) return pick(exDeg ? incoming : existing);

  if (
    incoming.figurePage != null &&
    existing.figurePage != null &&
    incoming.figurePage > existing.figurePage &&
    incoming.stemLatex.trim().length > existing.stemLatex.trim().length * 1.15
  ) {
    return pick(incoming);
  }
  return pick(existing);
}

export interface SpatialAuditableOptionFigure {
  optionKey: string;
  partId?: string | null;
  partNo?: string | null;
  figureBbox?: FigureBbox | null;
  figurePage?: number | null;
  rawReportedPage?: number | null;
  verificationStatus?: SpatialVerificationStatus;
  verificationNote?: string;
}

export interface SpatialAuditablePartFigure {
  partId?: string | null;
  partNo: string;
  figureBbox?: FigureBbox | null;
  figurePage?: number | null;
  rawReportedPage?: number | null;
  verificationStatus?: SpatialVerificationStatus;
  verificationNote?: string;
}

export interface SpatialAuditableQuestion {
  no: string;
  stemPage?: number | null;
  figureBbox?: FigureBbox | null;
  figurePage?: number | null;
  rawReportedFigurePage?: number | null;
  figureVerificationStatus?: SpatialVerificationStatus;
  figureVerificationNote?: string;
  optionFigures?: SpatialAuditableOptionFigure[];
  partFigures?: SpatialAuditablePartFigure[];
}

/**
 * Multi-page extraction spatial consistency audit:
 * 1. Detects stem-vs-figure page inversions (`figurePage < stemPage`) and sticky Page-1 regressions
 *    after prior questions have already progressed to Page 2+.
 * 2. Detects heavy same-page cross-question bbox overlaps (`overlap_warning`), upgrading sticky Page-1
 *    collisions into `page_mismatch_warning`.
 */
export function auditExtractedQuestionsSpatial<T extends SpatialAuditableQuestion>(
  questions: readonly T[],
  totalPages: number,
): Array<T & { figureVerificationStatus: SpatialVerificationStatus; figureVerificationNote: string }> {
  if (questions.length === 0) return [];
  const initStatus = <R extends { verificationStatus?: SpatialVerificationStatus; verificationNote?: string }>(r: R) => ({
    ...r,
    verificationStatus: r.verificationStatus ?? ('unverified' as SpatialVerificationStatus),
    verificationNote: r.verificationNote ?? '',
  });
  const cloned = questions.map((q) => ({
    ...q,
    figureVerificationStatus: q.figureVerificationStatus ?? ('unverified' as SpatialVerificationStatus),
    figureVerificationNote: q.figureVerificationNote ?? '',
    ...(q.optionFigures ? { optionFigures: q.optionFigures.map(initStatus) } : {}),
    ...(q.partFigures ? { partFigures: q.partFigures.map(initStatus) } : {}),
  }));

  // 1. Cross-page monotonicity & sticky-Page-1 audit (covers stem, optionFigures, and partFigures)
  if (totalPages > 1) {
    const anchorPages = cloned.map((q) => q.stemPage ?? null);
    const questionMaxTrustedPage = (idx: number, ignoreWarning: boolean): number => {
      const item = cloned[idx];
      let best = anchorPages[idx] ?? 0;
      if (
        item.figurePage != null &&
        (!ignoreWarning || item.figureVerificationStatus !== 'page_mismatch_warning')
      ) {
        best = Math.max(best, item.figurePage);
      }
      for (const pf of item.partFigures ?? []) {
        if (pf.figurePage != null && (!ignoreWarning || pf.verificationStatus !== 'page_mismatch_warning')) {
          best = Math.max(best, pf.figurePage);
        }
      }
      for (const opt of item.optionFigures ?? []) {
        if (opt.figurePage != null && (!ignoreWarning || opt.verificationStatus !== 'page_mismatch_warning')) {
          best = Math.max(best, opt.figurePage);
        }
      }
      return best;
    };

    const auditFigurePage = (
      qIdx: number,
      figPage: number,
      stemPage: number | null,
      label: string,
    ): { status: 'page_mismatch_warning'; note: string } | null => {
      if (stemPage != null && figPage < stemPage) {
        return {
          status: 'page_mismatch_warning',
          note: `${label}题干在第 ${stemPage} 页，但配图页码标为第 ${figPage} 页，疑似页码错标`,
        };
      }
      let earlierAdvanced = 0;
      let maxEarlierPage = 1;
      for (let j = 0; j < qIdx; j++) {
        const prevBest = questionMaxTrustedPage(j, true);
        if (prevBest > figPage) {
          earlierAdvanced += 1;
          if (prevBest > maxEarlierPage) maxEarlierPage = prevBest;
        }
      }
      let laterAdvanced = 0;
      for (let k = qIdx + 1; k < cloned.length; k++) {
        if (questionMaxTrustedPage(k, false) > figPage) laterAdvanced += 1;
      }
      if ((earlierAdvanced >= 2 || (earlierAdvanced >= 1 && laterAdvanced >= 1)) && maxEarlierPage > figPage) {
        return {
          status: 'page_mismatch_warning',
          note: `前序题目已进入第 ${maxEarlierPage} 页，${label}配图仍标为第 ${figPage} 页，疑似错页粘滞`,
        };
      }
      return null;
    };

    for (let i = 0; i < cloned.length; i++) {
      const q = cloned[i];
      const stemPage = q.stemPage ?? null;
      if (q.figureBbox && q.figurePage != null) {
        const hit = auditFigurePage(i, q.figurePage, stemPage, `第 ${q.no} 题`);
        if (hit) {
          q.figureVerificationStatus = hit.status;
          q.figureVerificationNote = hit.note;
        }
      }
      for (const pf of q.partFigures ?? []) {
        if (!pf.figureBbox || pf.figurePage == null) continue;
        const hit = auditFigurePage(i, pf.figurePage, stemPage, `第 ${q.no} 题${pf.partNo}`);
        if (hit) {
          pf.verificationStatus = hit.status;
          pf.verificationNote = hit.note;
        }
      }
      for (const opt of q.optionFigures ?? []) {
        if (!opt.figureBbox || opt.figurePage == null) continue;
        const optLabel = opt.partNo
          ? `第 ${q.no} 题${opt.partNo}选项 ${opt.optionKey}`
          : `第 ${q.no} 题选项 ${opt.optionKey}`;
        const hit = auditFigurePage(i, opt.figurePage, stemPage, optLabel);
        if (hit) {
          opt.verificationStatus = hit.status;
          opt.verificationNote = hit.note;
        }
      }
    }
  }

  // 2. Same-page cross-question overlap audit
  type BoxRef = {
    qIdx: number;
    no: string;
    page: number;
    bbox: FigureBbox;
    apply: (status: SpatialVerificationStatus, note: string) => void;
  };
  const rank = (s: SpatialVerificationStatus | undefined) =>
    s === 'page_mismatch_warning' ? 3 : s === 'overlap_warning' ? 2 : 1;
  const boxesByPage = new Map<number, BoxRef[]>();
  const addBox = (ref: BoxRef) => {
    const arr = boxesByPage.get(ref.page) ?? [];
    arr.push(ref);
    boxesByPage.set(ref.page, arr);
  };

  for (let i = 0; i < cloned.length; i++) {
    const q = cloned[i];
    if (q.figureBbox && q.figurePage != null) {
      addBox({
        qIdx: i,
        no: q.no,
        page: q.figurePage,
        bbox: q.figureBbox,
        apply: (st, note) => {
          if (rank(st) > rank(q.figureVerificationStatus)) {
            q.figureVerificationStatus = st;
            q.figureVerificationNote = note;
          }
        },
      });
    }
    for (const opt of q.optionFigures ?? []) {
      if (!opt.figureBbox || opt.figurePage == null) continue;
      addBox({
        qIdx: i,
        no: q.no,
        page: opt.figurePage,
        bbox: opt.figureBbox,
        apply: (st, note) => {
          if (rank(st) > rank(opt.verificationStatus)) {
            opt.verificationStatus = st;
            opt.verificationNote = note;
          }
        },
      });
    }
    for (const pf of q.partFigures ?? []) {
      if (!pf.figureBbox || pf.figurePage == null) continue;
      addBox({
        qIdx: i,
        no: q.no,
        page: pf.figurePage,
        bbox: pf.figureBbox,
        apply: (st, note) => {
          if (rank(st) > rank(pf.verificationStatus)) {
            pf.verificationStatus = st;
            pf.verificationNote = note;
          }
        },
      });
    }
  }

  for (const [pageNum, refs] of boxesByPage.entries()) {
    for (let a = 0; a < refs.length; a++) {
      for (let b = a + 1; b < refs.length; b++) {
        const ra = refs[a];
        const rb = refs[b];
        if (ra.qIdx === rb.qIdx) continue;
        const { iou, minOverlapRatio } = bboxOverlapMetrics(ra.bbox, rb.bbox);
        if (iou < 0.2 && minOverlapRatio < 0.35) continue;

        const later = ra.qIdx < rb.qIdx ? rb : ra;
        const earlier = ra.qIdx < rb.qIdx ? ra : rb;
        const laterQ = cloned[later.qIdx];
        const hasEarlierP2 =
          totalPages > 1 &&
          pageNum === 1 &&
          ((laterQ.stemPage != null && laterQ.stemPage >= 2) ||
            cloned.slice(0, later.qIdx).some((prev) => (prev.stemPage ?? 0) >= 2 || (prev.figurePage ?? 0) >= 2));

        if (hasEarlierP2) {
          later.apply(
            'page_mismatch_warning',
            `第 ${later.no} 题配图框与第 1 页第 ${earlier.no} 题配图区域高度重叠，疑似错标为第 1 页`,
          );
        } else {
          earlier.apply('overlap_warning', `与第 ${pageNum} 页第 ${later.no} 题配图区域高度重叠，请核对原卷裁切范围`);
          later.apply('overlap_warning', `与第 ${pageNum} 页第 ${earlier.no} 题配图区域高度重叠，请核对原卷裁切范围`);
        }
      }
    }
  }

  return cloned;
}
