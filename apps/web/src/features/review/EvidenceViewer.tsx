import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { BookOpen, Focus, Minus, Plus, ScanSearch } from 'lucide-react';
import { Link } from 'react-router-dom';
import { CompositeQuestionView } from '@/components/CompositeQuestionView';
import { MathText } from '@/components/MathText';
import { api } from '@/lib/api';
import { resolveStageFocusBoxes } from '../batches/resultPosition';
import { InkDetail, type SliceBox } from './InkSlice';
import type { Task } from './useReviewSnapshot';
import type { Change, Draft } from './draft';

export { InkDetail };
export type ImageState = 'loading' | 'ready' | 'failed';
type ViewerProps = { task: Task; draft: Draft; change: (value: Change) => void };

export function EvidenceViewer({
  task,
  draft,
  change,
  state,
  onState,
  onPage,
}: ViewerProps & {
  onPage: (page: number) => void;
  state: ImageState;
  onState: (state: ImageState) => void;
}) {
  const { result, submission } = task;
  const { page, zoom, reference, lens } = draft;
  const ready = state === 'ready';
  const failed = state === 'failed';
  const viewportRef = useRef<HTMLDivElement>(null);
  const sheetRef = useRef<HTMLDivElement>(null);
  const [focus, setFocus] = useState<SliceBox>();
  const [viewportSize, setViewportSize] = useState<{ width: number; height: number }>({ width: 0, height: 0 });
  const [naturalSize, setNaturalSize] = useState<{ width: number; height: number }>({ width: 0, height: 0 });

  useLayoutEffect(() => {
    const el = viewportRef.current;
    if (!el) return;
    const sync = () => setViewportSize({ width: el.clientWidth, height: el.clientHeight });
    sync();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(sync);
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  function magnify(event: React.MouseEvent<HTMLImageElement>) {
    const bounds = event.currentTarget.getBoundingClientRect();
    const x = ((event.clientX - bounds.left) * 1000) / bounds.width;
    const y = ((event.clientY - bounds.top) * 1000) / bounds.height;
    setFocus([Math.max(0, x - 160), Math.max(0, y - 50), Math.min(1000, x + 160), Math.min(1000, y + 50)]);
    change({ lens: true });
  }

  const paper = result.paperQuestion;
  const source = paper ?? result.draftQuestion;
  const analysis = source?.analysisLatex?.replace(/^[\s，,]+/, '');
  const figure = paper?.figureImageKey;
  const figureImageUrl = figure
    ? paper.fromPool
      ? api.poolQuestionFigureUrl(paper.id, figure)
      : api.paperQuestionFigureUrl(paper.paperId, paper.id, figure)
    : null;

  const { boxes, primaryBox, fallbackAnchorY } = resolveStageFocusBoxes(result, submission.pageCount, page);
  const hasMeasuredFit =
    viewportSize.width > 80 &&
    viewportSize.height > 80 &&
    naturalSize.width > 0 &&
    naturalSize.height > 0;
  const fitWidth = hasMeasuredFit
    ? Math.min(
        Math.max(200, viewportSize.width - 36),
        Math.max(200, viewportSize.height - 28) * (naturalSize.width / naturalSize.height),
      )
    : 0;
  const sheetStyle = fitWidth > 0 ? { width: `${Math.round(fitWidth * (zoom / 100))}px` } : { width: `${zoom}%` };

  useEffect(() => {
    if (!ready || lens) return;
    const vp = viewportRef.current;
    const sheet = sheetRef.current;
    if (!vp || !sheet || typeof vp.scrollTo !== 'function') return;
    const centerYRatio = primaryBox
      ? (primaryBox[1] + primaryBox[3]) / 2000
      : fallbackAnchorY != null
        ? fallbackAnchorY / 1000
        : null;
    const centerXRatio = primaryBox ? (primaryBox[0] + primaryBox[2]) / 2000 : 0.5;
    if (centerYRatio == null || (sheet.offsetHeight <= vp.clientHeight && sheet.offsetWidth <= vp.clientWidth)) {
      vp.scrollTo({ top: 0, left: 0 });
      return;
    }
    const targetTop = Math.max(0, sheet.offsetTop + sheet.offsetHeight * centerYRatio - vp.clientHeight * 0.48);
    const targetLeft = Math.max(0, sheet.offsetLeft + sheet.offsetWidth * centerXRatio - vp.clientWidth * 0.5);
    vp.scrollTo({ top: targetTop, left: targetLeft });
  }, [ready, zoom, page, reference, lens, primaryBox, fallbackAnchorY, fitWidth]);

  const isFocusedZoom = zoom >= 140;

  return (
    <section className="review-stage" aria-label="原卷证据">
      <div className="review-tools">
        <div className="review-tools-left">
          <strong>{submission.label}</strong>
          {submission.pageCount > 1 && (
            <div className="review-pages-inline" role="group" aria-label="答卷页码">
              {Array.from({ length: submission.pageCount }, (_, i) => (
                <button
                  type="button"
                  key={i}
                  aria-pressed={page === i + 1}
                  onClick={() => page !== i + 1 && onPage(i + 1)}
                >
                  第 {i + 1} 页
                </button>
              ))}
            </div>
          )}
        </div>
        <div className="review-tools-right">
          <div className="review-zoom">
            <button type="button" aria-label="缩小" disabled={zoom <= 75} onClick={() => change({ zoom: zoom - 25 })}>
              <Minus />
            </button>
            <button type="button" aria-label="还原缩放" onClick={() => change({ zoom: 100 })}>
              {zoom}%
            </button>
            <button type="button" aria-label="放大" disabled={zoom >= 225} onClick={() => change({ zoom: zoom + 25 })}>
              <Plus />
            </button>
          </div>
          {(primaryBox || fallbackAnchorY != null) && (
            <button
              type="button"
              aria-pressed={isFocusedZoom}
              onClick={() => change({ zoom: isFocusedZoom ? 100 : 150 })}
              title={isFocusedZoom ? '切回整页总览' : '放大并聚焦作答区域'}
            >
              <Focus />
              {isFocusedZoom ? '整页' : '聚焦'}
            </button>
          )}
          <button type="button" aria-pressed={lens} onClick={() => change({ lens: !lens })}>
            <ScanSearch />
            局部 <kbd>L</kbd>
          </button>
          <button type="button" aria-expanded={reference} onClick={() => change({ reference: !reference })}>
            <BookOpen />
            原题与参考答案 <kbd>R</kbd>
          </button>
          <Link to={`/batches/${submission.batchId}/submissions/${submission.id}?resultId=${result.id}`}>
            整卷精修
          </Link>
        </div>
      </div>

      {reference && (
        <div className="review-reference">
          <div>
            {paper ? (
              <CompositeQuestionView
                stemLatex={paper.stemLatex}
                paperId={paper.paperId}
                paperQuestionId={paper.id}
                questionId={paper.questionId}
                figureImageUrl={figureImageUrl}
                figureSvg={paper.figureSvg}
                figureMode={paper.figureMode}
                figureKind={paper.figureKind}
                figureCaption={paper.figureCaption}
                structuredOptions={paper.structuredOptions}
                optionsJson={paper.optionsJson}
                optionLayout={paper.optionLayout}
                parts={paper.parts}
                showPartAnswers
                showPartRubric
              />
            ) : (
              <MathText text={source?.stemLatex} emptyFallback="此题暂无关联题干" />
            )}
            <div>
              <strong>参考答案</strong>
              <MathText text={source?.answerLatex} emptyFallback="暂无参考答案" />
            </div>
            {analysis && (
              <div className="[line-break:strict]">
                <strong>解析</strong>
                <MathText text={analysis} />
              </div>
            )}
          </div>
        </div>
      )}

      <div ref={viewportRef} className="review-viewport">
        {submission.pageCount > 0 && !failed ? (
          <div ref={sheetRef} className="review-sheet" style={sheetStyle}>
            <img
              key={page}
              onClick={magnify}
              title="点击原卷任意处查看高清局部"
              src={api.submissionPageUrl(submission.id, page)}
              alt={submission.label + ' · 原卷第 ' + page + ' 页'}
              onLoad={(event) => {
                setNaturalSize({
                  width: event.currentTarget.naturalWidth,
                  height: event.currentTarget.naturalHeight,
                });
                onState('ready');
              }}
              onError={() => onState('failed')}
            />
            {boxes.map(([x, y, right, bottom], index) => (
              <div
                key={index}
                className="review-box"
                style={{
                  left: x / 10 + '%',
                  top: y / 10 + '%',
                  width: (right - x) / 10 + '%',
                  height: (bottom - y) / 10 + '%',
                }}
              >
                {index === 0 && <span className="review-box-tag">第 {result.questionNo} 题</span>}
              </div>
            ))}
            {!boxes.length && fallbackAnchorY != null && (
              <div className="review-anchor" style={{ top: fallbackAnchorY / 10 + '%' }}>
                <span className="review-anchor-tag">第 {result.questionNo} 题定位</span>
              </div>
            )}
          </div>
        ) : (
          <div className="review-empty">
            原卷第 {page} 页暂不可用
            {failed && (
              <button type="button" onClick={() => onState('loading')}>
                重试
              </button>
            )}
          </div>
        )}
      </div>

      {lens && ready && (
        <div className="review-lens">
          <InkDetail
            key={page}
            task={task}
            page={page}
            focus={focus ?? (boxes.length ? undefined : [350, 450, 650, 550])}
          />
        </div>
      )}
    </section>
  );
}
