import { z } from 'zod';

const entityId = z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/);
const isoDate = z.iso.datetime();
const noNul = (s: string) => !s.includes('\u0000');
const safeText = (max: number) => z.string().max(max).refine(noNul, '不允许包含 NUL 字符');
const coord = z.number().min(0).max(1000);
const normalizedBbox = z
  .tuple([coord, coord, coord, coord])
  .refine(([x1, y1, x2, y2]) => x1 < x2 && y1 < y2, '归一化坐标框无效');

export const documentPageOwnerType = z.enum(['paper', 'submission']);
export type DocumentPageOwnerType = z.output<typeof documentPageOwnerType>;

export const documentPage = z.object({
  id: entityId,
  ownerType: documentPageOwnerType,
  ownerId: entityId,
  pageSetId: safeText(128).min(1),
  pageIndex: z.number().int().min(1).max(200),
  sourceFileIndex: z.number().int().nonnegative().default(0),
  sourcePageNo: z.number().int().min(1).default(1),
  printedPageLabel: safeText(120).default(''),
  widthPx: z.number().int().positive(),
  heightPx: z.number().int().positive(),
  rotationDeg: z.union([z.literal(0), z.literal(90), z.literal(180), z.literal(270)]).default(0),
  pdfMatrix: z
    .tuple([z.number(), z.number(), z.number(), z.number(), z.number(), z.number()])
    .nullable()
    .default(null),
  fullImageKey: safeText(512).min(1),
  previewImageKey: safeText(512).min(1),
  createdAt: isoDate,
});
export type DocumentPage = z.output<typeof documentPage>;
export type DocumentPageInput = z.input<typeof documentPage>;

export const spatialRegionTargetType = z.enum([
  'question_stem_figure',
  'option_figure',
  'part_figure',
  'part_option_figure',
  'answer_work',
  'annotated_figure',
]);
export type SpatialRegionTargetType = z.output<typeof spatialRegionTargetType>;

export const spatialRegionCropMode = z.enum(['default', 'option', 'raw_manual', 'answer_slice']);
export type SpatialRegionCropMode = z.output<typeof spatialRegionCropMode>;

export const spatialRegionOrigin = z.enum(['ai', 'teacher_manual', 'auto_split']);
export type SpatialRegionOrigin = z.output<typeof spatialRegionOrigin>;

export const spatialVerificationStatus = z.enum([
  'unverified',
  'verified',
  'clipped_warning',
  'overlap_warning',
  'page_mismatch_warning',
  'rejected',
]);
export type SpatialVerificationStatus = z.output<typeof spatialVerificationStatus>;

export const spatialRegion = z.object({
  id: entityId,
  documentPageId: entityId,
  targetType: spatialRegionTargetType,
  targetId: entityId,
  subKey: safeText(128).default(''),
  bboxNorm: normalizedBbox,
  rawReportedPage: z.number().int().min(1).max(200).nullable().default(null),
  cropImageKey: safeText(512).nullable().default(null),
  cropMode: spatialRegionCropMode.default('default'),
  origin: spatialRegionOrigin.default('ai'),
  verificationStatus: spatialVerificationStatus.default('unverified'),
  verificationNote: safeText(1000).default(''),
  diagramIrVersion: safeText(64).nullable().default(null),
  redrawQualityScore: z.number().min(0).max(1).nullable().default(null),
  createdAt: isoDate,
  updatedAt: isoDate,
});
export type SpatialRegion = z.output<typeof spatialRegion>;
export type SpatialRegionInput = z.input<typeof spatialRegion>;
