import { useEffect, useRef, useState } from 'react';
import { api } from '@/lib/api';
import { resolveStageFocusBoxes, resultPosition } from '../batches/resultPosition';
import type { Task } from './useReviewSnapshot';

export type SliceBox = [number, number, number, number];

function RegionSlice({ url, box }: { url: string; box: SliceBox }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const [left, top, right, bottom] = box;
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    const image = new Image();
    image.onload = () => {
      const sheet = canvas.current;
      if (!sheet) return;
      const dx = image.naturalWidth / 1000;
      const dy = image.naturalHeight / 1000;
      sheet.width = Math.max(1, Math.round((right - left) * dx));
      sheet.height = Math.max(1, Math.round((bottom - top) * dy));
      sheet.getContext('2d')?.drawImage(
        image,
        left * dx,
        top * dy,
        sheet.width,
        sheet.height,
        0,
        0,
        sheet.width,
        sheet.height,
      );
      setFailed(false);
    };
    image.onerror = () => setFailed(true);
    image.src = url;
    return () => {
      image.onload = null;
      image.onerror = null;
    };
  }, [url, left, top, right, bottom]);
  return (
    <>
      <canvas ref={canvas} hidden={failed} className="review-slice" aria-label="原始笔迹局部放大" />
      {failed && <p>局部图片读取失败，请核对原卷。</p>}
    </>
  );
}

export function InkDetail({ task, page, focus }: { task: Task; page: number; focus?: SliceBox }) {
  const { result, submission } = task;
  const [failed, setFailed] = useState(false);
  const resolved = resolveStageFocusBoxes(result, submission.pageCount, page);
  const box = focus ?? resolved.primaryBox ?? undefined;
  if (!box && result.answerSliceKey && page === result.page && !failed) {
    return (
      <img
        className="review-slice"
        src={api.resultSliceUrl(result.id, { cacheBust: result.answerSliceKey })}
        onError={() => setFailed(true)}
        alt="原始笔迹局部放大"
      />
    );
  }
  const anchor = resultPosition(result, submission.pageCount).anchorY;
  if (!box && (page !== result.page || anchor === null)) return <p>暂无局部定位，点击原卷可放大任意位置。</p>;
  return (
    <RegionSlice
      url={api.submissionPageUrl(submission.id, page)}
      box={box ?? [0, Math.max(0, anchor! - 80), 1000, Math.min(1000, anchor! + 80)]}
    />
  );
}
