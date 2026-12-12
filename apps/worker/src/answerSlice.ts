import { randomUUID } from 'node:crypto';
import type { QuestionResult } from '@hongbi/schema';
export {
  computeAnswerSliceRect,
  cropAnswerRegionsSlice,
  mergeOverlappingAnswerRegions,
} from '@hongbi/pi-grader';
export type { CropAnswerSliceOptions } from '@hongbi/pi-grader';

const safeSliceSegment = (raw: string) => raw.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 32) || 'q';

/**
 * 构建学生作答 2D 切片存储键：submissions/{submissionId}/slices/{questionNo}-{uuid}.webp
 */
export function buildAnswerSliceKey(submissionId: string, questionNo: string): string {
  return `submissions/${submissionId}/slices/${safeSliceSegment(questionNo)}-${randomUUID()}.webp`;
}

/**
 * 磁盘友好落盘策略：
 * - 满分正确且无需复核题（verdict === 'correct' && status === 'ok'）不写切片文件（0 磁盘开销，查看时走动态实时裁切）；
 * - 失分题或待复核题自动持久化轻量 WebP 切片。
 */
export function shouldPersistAnswerSlice(
  verdict: QuestionResult['verdict'],
  status: QuestionResult['status'],
): boolean {
  return verdict !== 'correct' || status === 'needs_review';
}

/**
 * 构建前端可直接渲染的学生作答切片 URL（若无坐标也无预存切片则返回 null）。
 */
export function buildAnswerSliceUrl(
  qr: Pick<QuestionResult, 'id' | 'answerSliceKey' | 'answerRegions' | 'anchorY'> | null | undefined,
): string | null {
  if (!qr) return null;
  if (!qr.answerSliceKey && !(qr.answerRegions && qr.answerRegions.length > 0) && qr.anchorY === null) {
    return null;
  }
  return (
    '/api/results/' +
    encodeURIComponent(qr.id) +
    '/slice' +
    (qr.answerSliceKey ? '?v=' + encodeURIComponent(qr.answerSliceKey) : '')
  );
}
