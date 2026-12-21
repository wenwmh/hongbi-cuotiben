export {
  computeAnswerSliceRect,
  computeFigureCropRect,
  cropAnswerRegionsSlice,
  cropPageFigure,
  mergeOverlappingAnswerRegions,
  normalizeVisionImage,
  rasterizeSvgToPng,
  readImageDimensions,
  transcodeRasterForLatex,
} from '@hongbi/grading-mcp';
export type {
  CropAnswerSliceOptions,
  CropRect,
  NormalizedVisionImage,
  NormalizeVisionImageOptions,
  TranscodedLatexRaster,
} from '@hongbi/grading-mcp';
export * from './catalog.js';
export * from './client.js';
export * from './diagram.js';
export * from './discovery.js';
export * from './grading.js';
export * from './paper.js';
export * from './paperSpatial.js';
export * from './prompts.js';
export * from './recheck.js';
export * from './regionGuardrails.js';
export * from './solve.js';
export * from './tools.js';
