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
 * - 普通满分正确且无定位告警、非教师手工重框题不写切片文件（0 磁盘开销，查看时走动态实时裁切）；
 * - 失分题、待复核题、存在定位告警（positionWarning）或教师手工精修过的切片自动持久化轻量 WebP。
 */
export function shouldPersistAnswerSlice(
  verdict: QuestionResult['verdict'],
  status: QuestionResult['status'],
  opts?: { hasPositionWarning?: boolean; hasTeacherRegion?: boolean },
): boolean {
  return (
    verdict !== 'correct' ||
    status === 'needs_review' ||
    Boolean(opts?.hasPositionWarning) ||
    Boolean(opts?.hasTeacherRegion)
  );
}

/**
 * 构建前端可直接渲染的学生作答切片 URL（若无坐标也无预存切片则返回 null）。
 * 无 answerSliceKey 时以 updatedAt 兜底 ?v= 防止动态裁切命中陈旧浏览器缓存。
 */
export function buildAnswerSliceUrl(
  qr:
    | (Pick<QuestionResult, 'id' | 'answerSliceKey' | 'answerRegions' | 'anchorY'> & {
        updatedAt?: string;
      })
    | null
    | undefined,
): string | null {
  if (!qr) return null;
  if (!qr.answerSliceKey && !(qr.answerRegions && qr.answerRegions.length > 0) && qr.anchorY === null) {
    return null;
  }
  const version = qr.answerSliceKey || qr.updatedAt;
  return (
    '/api/results/' +
    encodeURIComponent(qr.id) +
    '/slice' +
    (version ? '?v=' + encodeURIComponent(version) : '')
  );
}
