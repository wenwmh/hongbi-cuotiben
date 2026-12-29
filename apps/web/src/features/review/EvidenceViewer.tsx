import { useEffect, useRef, useState } from 'react';
import { BookOpen, FileText, Minus, Plus, ScanSearch } from 'lucide-react';
import { Link } from 'react-router-dom';
import { CompositeQuestionView } from '@/components/CompositeQuestionView';
import { MathText } from '@/components/MathText';
import { api } from '@/lib/api';
import { resultPosition } from '../batches/resultPosition';
import type { Task } from './useReviewSnapshot';
import type { Change, Draft } from './draft';

type ViewerProps = { task: Task; draft: Draft; change: (value: Change) => void };
type Box = [number, number, number, number];

function pageBoxes(task: Task, page: number): Box[] {
  const position = resultPosition(task.result, task.submission.pageCount);
  return position.regions.filter((region) => region.page === page).map((region) => region.bbox);
}

function RegionSlice({ url, box }: { url: string; box: Box }) {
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
      sheet.getContext('2d')?.drawImage(image, left * dx, top * dy, sheet.width, sheet.height,
        0, 0, sheet.width, sheet.height);
      setFailed(false);
    };
    image.onerror = () => setFailed(true);
    image.src = url;
    return () => {
      image.onload = null;
      image.onerror = null;
    };
  }, [url, left, top, right, bottom]);
  return <>
    <canvas ref={canvas} hidden={failed} className="review-slice" aria-label="原始笔迹局部放大" />
    {failed && <p>局部图片读取失败，请核对原卷。</p>}
  </>;
}

export function InkDetail({ task, page, focus }: { task: Task; page: number; focus?: Box }) {
  const { result, submission } = task;
  const [failed, setFailed] = useState(false);
  const box = focus ?? pageBoxes(task, page)[0];
  if (!box && result.answerSliceKey && page === result.page && !failed) {
    return <img className="review-slice" src={api.resultSliceUrl(result.id, { cacheBust: result.answerSliceKey })}
      onError={() => setFailed(true)} alt="原始笔迹局部放大" />;
  }
  const anchor = resultPosition(result, submission.pageCount).anchorY;
  if (!box && (page !== result.page || anchor === null)) return <p>暂无局部定位，点击原卷可放大任意位置。</p>;
  return <RegionSlice url={api.submissionPageUrl(submission.id, page)}
    box={box ?? [0, Math.max(0, anchor! - 80), 1000, Math.min(1000, anchor! + 80)]} />;
}

export function EvidenceViewer({ task, draft, change, ready, onReady }: ViewerProps & {
  ready: boolean; onReady: (page: number) => void;
}) {
  const { result, submission } = task;
  const { page, zoom, reference, lens } = draft;
  const [failed, setFailed] = useState(false);
  const target = useRef<HTMLDivElement>(null);
  const [focus, setFocus] = useState<Box>();
  function magnify(event: React.MouseEvent<HTMLImageElement>) {
    const bounds = event.currentTarget.getBoundingClientRect();
    const x = (event.clientX - bounds.left) * 1000 / bounds.width;
    const y = (event.clientY - bounds.top) * 1000 / bounds.height;
    setFocus([Math.max(0, x - 150), Math.max(0, y - 42), Math.min(1000, x + 150), Math.min(1000, y + 42)]);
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
  const boxes = pageBoxes(task, page);
  const position = resultPosition(result, submission.pageCount);
  const anchor = page === result.page ? position.anchorY : null;
  useEffect(() => {
    if (ready && !lens) target.current?.scrollIntoView({ block: 'center', inline: 'center' });
  }, [ready, zoom, page, reference, lens]);
  return <section className="review-stage" aria-label="原卷证据">
    <div className="review-tools">
      <strong>{submission.label}</strong>
      <div className="review-zoom">
        <button aria-label="缩小" disabled={zoom <= 75} onClick={() => change({ zoom: zoom - 25 })}><Minus /></button>
        <button aria-label="还原缩放" onClick={() => change({ zoom: 100 })}>{zoom}%</button>
        <button aria-label="放大" disabled={zoom >= 225} onClick={() => change({ zoom: zoom + 25 })}><Plus /></button>
      </div>
      <button aria-pressed={lens} onClick={() => change({ lens: !lens })}><ScanSearch />局部 <kbd>L</kbd></button>
      <Link to={`/batches/${submission.batchId}/submissions/${submission.id}?resultId=${result.id}`}>整卷精修</Link>
    </div>
    <div className="review-viewport">
      {submission.pageCount > 0 && !failed ?
        <div className="review-sheet" style={{ width: zoom + '%' }}>
          <img key={page} onClick={magnify} title="点击原卷放大此处" src={api.submissionPageUrl(submission.id, page)}
            alt={submission.label + ' · 原卷第 ' + page + ' 页'} onLoad={() => onReady(page)}
            onError={() => setFailed(true)} />
          {boxes.map(([x, y, right, bottom], index) =>
            <div key={index} ref={index === 0 ? target : null} className="review-box"
              style={{ left: x / 10 + '%', top: y / 10 + '%', width: (right - x) / 10 + '%', height: (bottom - y) / 10 + '%' }} />)}
          {!boxes.length && anchor != null && <div ref={target} className="review-anchor" style={{ top: anchor / 10 + '%' }} />}
        </div> :
        <div className="review-empty">原卷第 {page} 页暂不可用
          {failed && <button onClick={() => setFailed(false)}>重试</button>}
        </div>}
    </div>
    {lens && ready && <div className="review-lens">
      <InkDetail key={page} task={task} page={page} focus={focus ?? (boxes.length ? undefined : [350, 450, 650, 550])} />
    </div>}
    <div className="review-pages">
      {Array.from({ length: submission.pageCount }, (_, i) =>
        <button key={i} className="aria-pressed:border-[var(--border-strong)]!" aria-pressed={page === i + 1} onClick={() => {
          if (page === i + 1) return;
          setFailed(false);
          setFocus(undefined);
          onReady(0);
          change({ page: i + 1 });
        }}><FileText />第 {i + 1} 页</button>)}
    </div>
    <div className="review-reference">
      <button aria-expanded={reference} onClick={() => change({ reference: !reference })}>
        <BookOpen />原题与参考答案 <kbd>R</kbd>
      </button>
      {reference && <div>
        {paper ? <CompositeQuestionView
          stemLatex={paper.stemLatex}
          paperId={paper.paperId} paperQuestionId={paper.id} questionId={paper.questionId}
          figureImageUrl={figureImageUrl} figureSvg={paper.figureSvg} figureMode={paper.figureMode}
          figureKind={paper.figureKind} figureCaption={paper.figureCaption}
          structuredOptions={paper.structuredOptions} optionsJson={paper.optionsJson}
          optionLayout={paper.optionLayout} parts={paper.parts} showPartAnswers showPartRubric
        /> : <MathText text={source?.stemLatex} emptyFallback="此题暂无关联题干" />}
        <div>
          <strong>参考答案</strong>
          <MathText text={source?.answerLatex} emptyFallback="暂无参考答案" />
        </div>
        {analysis && <div className="[line-break:strict]">
          <strong>解析</strong>
          <MathText text={analysis} />
        </div>}
      </div>}
    </div>
  </section>;
}
