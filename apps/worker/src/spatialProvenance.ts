import { createHash } from 'node:crypto';
import { listIn } from '@hongbi/db';
import type { Repositories } from '@hongbi/db';
import type {
  DocumentPage,
  DocumentPageOwnerType,
  FigureBbox,
  SpatialRegion,
  SpatialRegionCropMode,
  SpatialRegionOrigin,
  SpatialRegionTargetType,
  SpatialVerificationStatus,
} from '@hongbi/schema';

export interface RenderedDocumentPageMeta {
  pageIndex: number;
  sourceFileIndex: number;
  sourcePageNo: number;
  printedPageLabel?: string;
  widthPx: number;
  heightPx: number;
  rotationDeg?: number;
  pdfMatrix?: [number, number, number, number, number, number] | null;
  fullImageKey: string;
  previewImageKey: string;
}

export interface SpatialRegionSpec {
  documentPageId: string;
  targetType: SpatialRegionTargetType;
  targetId: string;
  subKey?: string;
  bboxNorm: FigureBbox;
  rawReportedPage?: number | null;
  cropImageKey?: string | null;
  cropMode?: SpatialRegionCropMode;
  origin?: SpatialRegionOrigin;
  verificationStatus?: SpatialVerificationStatus;
  verificationNote?: string;
  diagramIrVersion?: string | null;
  redrawQualityScore?: number | null;
}

function shortSha(parts: readonly string[]): string {
  return createHash('sha256').update(parts.join('\u001f')).digest('hex').slice(0, 32);
}

function compareSpatialId(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

export function normalizeRotationDeg(raw: number | undefined | null): 0 | 90 | 180 | 270 {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return 0;
  const mod = ((Math.round(raw / 90) * 90) % 360 + 360) % 360;
  if (mod === 90 || mod === 180 || mod === 270) return mod;
  return 0;
}

export function documentPageIdFor(
  ownerType: DocumentPageOwnerType,
  ownerId: string,
  pageSetId: string,
  pageIndex: number,
): string {
  return `dp_${shortSha([ownerType, ownerId, pageSetId, String(pageIndex)])}`;
}

export function spatialRegionIdFor(
  targetType: SpatialRegionTargetType,
  targetId: string,
  subKey = '',
): string {
  return `sr_${shortSha([targetType, targetId, subKey])}`;
}

export async function upsertDocumentPages(
  tx: Repositories,
  opts: {
    ownerType: DocumentPageOwnerType;
    ownerId: string;
    pageSetId: string;
    pages: readonly RenderedDocumentPageMeta[];
    at: string;
  },
): Promise<Map<number, DocumentPage>> {
  const existing = await tx.list('documentPages', {
    ownerType: opts.ownerType,
    ownerId: opts.ownerId,
    pageSetId: opts.pageSetId,
  });
  const existingByIndex = new Map<number, DocumentPage>(existing.map((p) => [p.pageIndex, p]));
  const keptIndices = new Set<number>();
  const out = new Map<number, DocumentPage>();

  for (const meta of opts.pages) {
    keptIndices.add(meta.pageIndex);
    const prev = existingByIndex.get(meta.pageIndex);
    const id = prev?.id ?? documentPageIdFor(opts.ownerType, opts.ownerId, opts.pageSetId, meta.pageIndex);
    const saved = await tx.put('documentPages', {
      id,
      ownerType: opts.ownerType,
      ownerId: opts.ownerId,
      pageSetId: opts.pageSetId,
      pageIndex: meta.pageIndex,
      sourceFileIndex: Math.max(0, Math.trunc(meta.sourceFileIndex)),
      sourcePageNo: Math.max(1, Math.trunc(meta.sourcePageNo)),
      printedPageLabel: (meta.printedPageLabel ?? '').slice(0, 120),
      widthPx: Math.max(1, Math.trunc(meta.widthPx)),
      heightPx: Math.max(1, Math.trunc(meta.heightPx)),
      rotationDeg: normalizeRotationDeg(meta.rotationDeg),
      pdfMatrix: meta.pdfMatrix ?? null,
      fullImageKey: meta.fullImageKey,
      previewImageKey: meta.previewImageKey,
      createdAt: prev?.createdAt ?? opts.at,
    });
    out.set(meta.pageIndex, saved);
  }

  const stalePageIds = existing
    .filter((prev) => !keptIndices.has(prev.pageIndex))
    .map((prev) => prev.id)
    .sort(compareSpatialId);
  for (const prevId of stalePageIds) {
    await tx.remove('documentPages', prevId);
  }

  return out;
}

export async function ensurePaperDocumentPage(
  tx: Repositories,
  opts: {
    paperId: string;
    pageIndex: number;
    widthPx: number;
    heightPx: number;
    fullImageKey: string;
    previewImageKey: string;
    at: string;
  },
): Promise<DocumentPage> {
  const existing = await tx.list('documentPages', {
    ownerType: 'paper',
    ownerId: opts.paperId,
    pageSetId: opts.paperId,
    pageIndex: opts.pageIndex,
  });
  if (existing.length > 0) return existing[0];
  const id = documentPageIdFor('paper', opts.paperId, opts.paperId, opts.pageIndex);
  return tx.put('documentPages', {
    id,
    ownerType: 'paper',
    ownerId: opts.paperId,
    pageSetId: opts.paperId,
    pageIndex: opts.pageIndex,
    sourceFileIndex: 0,
    sourcePageNo: opts.pageIndex,
    printedPageLabel: '',
    widthPx: Math.max(1, Math.trunc(opts.widthPx)),
    heightPx: Math.max(1, Math.trunc(opts.heightPx)),
    rotationDeg: 0,
    pdfMatrix: null,
    fullImageKey: opts.fullImageKey,
    previewImageKey: opts.previewImageKey,
    createdAt: opts.at,
  });
}

export async function upsertSpatialRegion(
  tx: Repositories,
  spec: SpatialRegionSpec,
  at: string,
): Promise<SpatialRegion> {
  const subKey = spec.subKey ?? '';
  const id = spatialRegionIdFor(spec.targetType, spec.targetId, subKey);
  const prev = await tx.get('spatialRegions', id);
  return tx.put('spatialRegions', {
    id,
    documentPageId: spec.documentPageId,
    targetType: spec.targetType,
    targetId: spec.targetId,
    subKey,
    bboxNorm: spec.bboxNorm,
    rawReportedPage: spec.rawReportedPage ?? null,
    cropImageKey: spec.cropImageKey ?? null,
    cropMode: spec.cropMode ?? 'default',
    origin: spec.origin ?? 'ai',
    verificationStatus: spec.verificationStatus ?? 'unverified',
    verificationNote: (spec.verificationNote ?? '').slice(0, 1000),
    diagramIrVersion: spec.diagramIrVersion ?? null,
    redrawQualityScore: spec.redrawQualityScore ?? null,
    createdAt: prev?.createdAt ?? at,
    updatedAt: at,
  });
}

export async function replaceQuestionSpatialRegions(
  tx: Repositories,
  targetId: string,
  specs: readonly SpatialRegionSpec[],
  at: string,
): Promise<void> {
  const existing = await tx.list('spatialRegions', { targetId });
  const nextIds = new Set<string>();
  for (const spec of specs) {
    const saved = await upsertSpatialRegion(tx, spec, at);
    nextIds.add(saved.id);
  }
  const staleRegionIds = existing
    .filter((prev) => !nextIds.has(prev.id))
    .map((prev) => prev.id)
    .sort(compareSpatialId);
  for (const prevId of staleRegionIds) {
    await tx.remove('spatialRegions', prevId);
  }
}

export async function deleteSpatialRegionsForTargets(
  tx: Repositories,
  targetIds: readonly string[],
  filter?: {
    targetType?: SpatialRegionTargetType;
    subKey?: string;
    paperId?: string;
  },
): Promise<void> {
  const uniqueIds = [...new Set(targetIds.filter(Boolean))];
  if (uniqueIds.length === 0) return;
  let regions = await listIn(tx, 'spatialRegions', 'targetId', uniqueIds);
  if (regions.length === 0) return;
  if (filter?.targetType) {
    regions = regions.filter((r) => r.targetType === filter.targetType);
  }
  if (filter?.subKey !== undefined) {
    regions = regions.filter((r) => r.subKey === filter.subKey);
  }
  if (filter?.paperId && regions.length > 0) {
    const paperPages = await tx.list('documentPages', {
      ownerType: 'paper',
      ownerId: filter.paperId,
    });
    const paperPageIds = new Set(paperPages.map((p) => p.id));
    regions = regions.filter((r) => paperPageIds.has(r.documentPageId));
  }
  const idsToDelete = regions.map((r) => r.id).sort(compareSpatialId);
  for (const rid of idsToDelete) {
    await tx.remove('spatialRegions', rid);
  }
}

export interface SpatialPruneQuestionSnapshot {
  figureImageKey?: string | null;
  structuredOptions?: ReadonlyArray<{ key: string; figureImageKey?: string | null }>;
  parts?: ReadonlyArray<{
    id: string;
    partNo?: string;
    figureImageKey?: string | null;
    structuredOptions?: ReadonlyArray<{ key: string; figureImageKey?: string | null }>;
  }>;
}

/**
 * Deletes spatial_regions bound to `targetIds` whose referenced figure on `live`
 * has been cleared or replaced with a different storage key (ordered by `id` asc).
 */
export async function pruneStaleSpatialRegionsForQuestion(
  tx: Repositories,
  targetIds: readonly string[],
  live: SpatialPruneQuestionSnapshot,
  opts?: { paperId?: string },
): Promise<void> {
  const uniqueIds = [...new Set(targetIds.filter(Boolean))];
  if (uniqueIds.length === 0) return;
  let regions = await listIn(tx, 'spatialRegions', 'targetId', uniqueIds);
  if (regions.length === 0) return;
  if (opts?.paperId) {
    const paperPages = await tx.list('documentPages', {
      ownerType: 'paper',
      ownerId: opts.paperId,
    });
    const paperPageIds = new Set(paperPages.map((p) => p.id));
    regions = regions.filter((r) => paperPageIds.has(r.documentPageId));
  }
  if (regions.length === 0) return;

  const optionByKey = new Map<string, string | null>();
  for (const opt of live.structuredOptions ?? []) {
    optionByKey.set(opt.key.trim().toUpperCase(), opt.figureImageKey ?? null);
  }
  const partById = new Map<
    string,
    { figureImageKey: string | null; options: Map<string, string | null> }
  >();
  for (const pt of live.parts ?? []) {
    const ptOpts = new Map<string, string | null>();
    for (const opt of pt.structuredOptions ?? []) {
      ptOpts.set(opt.key.trim().toUpperCase(), opt.figureImageKey ?? null);
    }
    partById.set(pt.id, { figureImageKey: pt.figureImageKey ?? null, options: ptOpts });
  }

  const matchesCurrentKey = (currentKey: string | null | undefined, cropKey: string | null): boolean => {
    if (!currentKey) return false;
    if (cropKey && cropKey !== currentKey) return false;
    return true;
  };

  const staleIds: string[] = [];
  for (const reg of regions) {
    if (reg.targetType === 'question_stem_figure') {
      if (!matchesCurrentKey(live.figureImageKey, reg.cropImageKey)) {
        staleIds.push(reg.id);
      }
      continue;
    }
    if (reg.targetType === 'option_figure') {
      const currentKey = optionByKey.get(reg.subKey.trim().toUpperCase()) ?? null;
      if (!matchesCurrentKey(currentKey, reg.cropImageKey)) {
        staleIds.push(reg.id);
      }
      continue;
    }
    if (reg.targetType === 'part_figure') {
      const partEntry = partById.get(reg.subKey);
      if (!matchesCurrentKey(partEntry?.figureImageKey ?? null, reg.cropImageKey)) {
        staleIds.push(reg.id);
      }
      continue;
    }
    if (reg.targetType === 'part_option_figure') {
      const sep = reg.subKey.indexOf(':');
      const partId = sep >= 0 ? reg.subKey.slice(0, sep) : '';
      const optKey = sep >= 0 ? reg.subKey.slice(sep + 1).trim().toUpperCase() : '';
      const currentKey = partById.get(partId)?.options.get(optKey) ?? null;
      if (!matchesCurrentKey(currentKey, reg.cropImageKey)) {
        staleIds.push(reg.id);
      }
    }
  }

  staleIds.sort(compareSpatialId);
  for (const rid of staleIds) {
    await tx.remove('spatialRegions', rid);
  }
}

export async function deleteDocumentPagesForOwner(
  tx: Repositories,
  ownerType: DocumentPageOwnerType,
  ownerId: string,
): Promise<void> {
  const pages = await tx.list('documentPages', { ownerType, ownerId });
  const pageIds = pages.map((p) => p.id).sort(compareSpatialId);
  for (const pid of pageIds) {
    await tx.remove('documentPages', pid);
  }
}

export async function findPreferredPaperPageForQuestion(
  db: Repositories,
  paperId: string,
  targetIds: readonly string[],
): Promise<{
  pageIndex: number;
  bboxNorm: FigureBbox;
  verificationStatus: SpatialVerificationStatus;
} | null> {
  const uniqueIds = [...new Set(targetIds.filter(Boolean))];
  if (uniqueIds.length === 0) return null;
  const regions = await listIn(db, 'spatialRegions', 'targetId', uniqueIds);
  if (regions.length === 0) return null;
  const stemRegions = regions
    .filter((r) => r.targetType === 'question_stem_figure')
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  const ordered = stemRegions.length > 0 ? stemRegions : regions;
  const pageIds = [...new Set(ordered.map((r) => r.documentPageId))];
  const docPages = await listIn(db, 'documentPages', 'id', pageIds);
  const pageById = new Map(docPages.map((p) => [p.id, p]));
  for (const reg of ordered) {
    const dp = pageById.get(reg.documentPageId);
    if (dp && dp.ownerType === 'paper' && dp.ownerId === paperId) {
      return {
        pageIndex: dp.pageIndex,
        bboxNorm: reg.bboxNorm as FigureBbox,
        verificationStatus: reg.verificationStatus,
      };
    }
  }
  return null;
}
