import { useEffect, useState } from 'react';
import { Maximize2, Minimize2 } from 'lucide-react';
import { QuestionFigureRenderer, type FigureGroup } from './QuestionFigureRenderer';
import type { ReviewCard } from './decisions';
import type { AssessmentClient } from '../api/client';

type LoadPage = AssessmentClient['evidence'];

function EvidenceImage({ id, caption, load }: { id: string; caption: string; load: LoadPage }) {
  const [src, setSrc] = useState<string>();
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    const controller = new AbortController();
    let url: string | undefined;
    setFailed(false);
    setSrc(undefined);
    load(id, controller.signal).then(blob => {
      if (!controller.signal.aborted) {
        url = URL.createObjectURL(blob);
        setSrc(url);
      }
    }).catch(() => {
      if (!controller.signal.aborted) setFailed(true);
    });
    return () => {
      controller.abort();
      if (url) URL.revokeObjectURL(url);
    };
  }, [id, load]);

  return (
    <figure>
      <figcaption>{caption}</figcaption>
      {failed ? <p role="alert">原卷暂时无法查看，请稍后重试。</p> :
        src ? <img src={src} alt={caption} onError={() => setFailed(true)} /> : <p>正在打开原卷…</p>}
    </figure>
  );
}

export function EvidenceStage({ pages, load, allowZoom, proposed }: {
  proposed?: FigureGroup;
  pages: ReviewCard['pages']; load: LoadPage; allowZoom: boolean;
}) {
  const [zoom, setZoom] = useState(false);
  const compare = pages.length > 1 || !!proposed;
  return (
    <section className="vn-stage" aria-label="原卷对照">
      <div className="vn-stage-head">
        <span>{compare ? '页面对照' : '学生原卷'}</span>
        {pages.length > 0 && allowZoom && (
          <button type="button" aria-label={zoom ? '适应宽度' : '放大原卷'} onClick={() => setZoom(!zoom)}>
            {zoom ? <Minimize2 size={17} /> : <Maximize2 size={17} />}
          </button>
        )}
      </div>
      <div className="vn-scroll">
        <div className="vn-scans" data-compare={compare} data-zoom={zoom}>
          {pages.map(p => <EvidenceImage key={p.id} {...p} load={load} />)}
          {!pages.length && <p>暂无可核对的原卷</p>}
          {proposed && <figure>
            <figcaption>待确认配图</figcaption>
            <QuestionFigureRenderer {...proposed} />
          </figure>}
        </div>
      </div>
    </section>
  );
}
