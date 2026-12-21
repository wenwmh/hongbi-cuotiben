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

  for (const prev of existing) {
    if (!keptIndices.has(prev.pageIndex)) {
      await tx.remove('documentPages', prev.id);
    }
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
  for (const prev of existing) {
    if (!nextIds.has(prev.id)) {
      await tx.remove('spatialRegions', prev.id);
    }
  }
}

export async function deleteDocumentPagesForOwner(
  tx: Repositories,
  ownerType: DocumentPageOwnerType,
  ownerId: string,
): Promise<void> {
  const pages = await tx.list('documentPages', { ownerType, ownerId });
  for (const p of pages) {
    await tx.remove('documentPages', p.id);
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
