import type { FigureBbox, QuestionResult } from '@hongbi/schema';
import { requestJson } from './api';

export interface RecropReplaceAllInput {
  page: number;
  bbox: FigureBbox;
}

/**
 * 审卷作答区域清理与整组重框接口封装（独立小模块，避免触碰 api.ts）。
 * 底层复用 requestJson，自动携带会话 epoch 与 AbortSignal 校验（StaleSessionError）。
 */
export const gradingRegionApi = {
  /** 整组替换（不传 regionIndex）：一次性清空旧多框，仅保留本次单框并重建切片 */
  recropReplaceAll: (resultId: string, body: RecropReplaceAllInput) =>
    requestJson<QuestionResult>(`/results/${encodeURIComponent(resultId)}/recrop-slice`, {
      method: 'POST',
      body: JSON.stringify({ page: body.page, bbox: body.bbox }),
    }),

  /** 删除单个多余作答区域，剩余 >=1 块时按剩余框重建切片，删至 0 块时安全清空 */
  deleteAnswerRegion: (resultId: string, regionIndex: number) =>
    requestJson<QuestionResult>(
      `/results/${encodeURIComponent(resultId)}/answer-regions/${encodeURIComponent(String(regionIndex))}`,
      { method: 'DELETE' },
    ),
};
