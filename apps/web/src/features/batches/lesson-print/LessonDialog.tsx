import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useQuery } from '@tanstack/react-query';
import { Button, buttonVariants, ModalDialog } from '@/components/ui/primitives';
import { MathText, formatMathSummaryText } from '@/components/MathText';
import { sanitizeSvgClient } from '@/components/SvgFigure';
import { api, downloadEndpoint } from '@/lib/api';
import { buildLessonPrintModel, type LessonSource } from './lessonModel';
import { LessonPrintBody } from './LessonPrintBody';
import { preflight } from './preflight';
import { loadScan, type LessonScan } from './scan';

interface Props {
  source: LessonSource;
  studentId?: string | null;
  classId?: string | null;
  dirty: () => boolean;
  close: () => void;
}

export default function LessonDialog({ source, studentId, classId, dirty, close }: Props) {
  const [snapshot] = useState(source);
  const { result, student } = snapshot;
  const [page, setPage] = useState(snapshot.page);
  const [index, setIndex] = useState(0);
  const [moveAnswer, setMoveAnswer] = useState(false);
  const [diagrams, setDiagrams] = useState<string[]>([]);
  const [diagramVersion, setDiagramVersion] = useState(0);
  const fileInput = useRef<HTMLInputElement>(null);
  const fileHint = useId();
  const [fileNames, setFileNames] = useState('');
  const [fileError, setFileError] = useState('');
  const [readingFile, setReadingFile] = useState(false);
  const [checked, setChecked] = useState<object>();
  const [downloading, setDownloading] = useState(false);
  const [downloadError, setDownloadError] = useState('');
  const [error, setError] = useState('');
  const [missing, setMissing] = useState(false);
  const portal = useRef<HTMLDivElement>(null);
  const similar = useQuery({
    queryKey: ['lesson-practice', result.mistakeId, classId, studentId],
    enabled: Boolean(result.mistakeId && (classId || studentId)),
    queryFn: async () => {
      const list = await api.listMistakes({ classId: classId ?? undefined, studentId: studentId ?? undefined });
      return list.find(m => m.id === result.mistakeId)?.similarItems?.filter(item => item.stemLatex?.trim()) ?? [];
    },
    retry: false,
    refetchOnWindowFocus: false,
  });
  const practice = similar.isError ? undefined : similar.data?.[index];
  const base = useMemo(() => buildLessonPrintModel({ ...snapshot, page }), [snapshot, page]);
  const model = useMemo(() => ({ ...base, review: { ...base.review, practice } }), [base, practice]);
  const { evidence, lesson } = model;
  const [scan, setScan] = useState<LessonScan | null>();
  useEffect(() => {
    let active = true;
    const controller = new AbortController();
    setScan(undefined);
    const timer = setTimeout(() => controller.abort(), 12000);
    void loadScan(evidence, controller.signal).then(image => {
      clearTimeout(timer);
      if (active) setScan(image ?? null);
    });
    return () => {
      clearTimeout(timer);
      active = false;
      controller.abort();
    };
  }, [evidence]);

  const layout = useMemo(() => ({ model, scan, diagrams, moveAnswer }), [model, scan, diagrams, moveAnswer]);
  const ready = checked === layout;
  useEffect(() => {
    const root = portal.current;
    setError('');
    if (!root || scan === undefined) return;
    let active = true;
    void preflight(root).then(() => {
      if (!active) return;
      setMissing(Boolean(root.querySelector('[data-missing]')));
      setChecked(layout);
    }).catch(reason => {
      if (active) setError(reason.message);
    });
    return () => { active = false; };
  }, [layout, scan]);

  function restoreOriginalFigures() {
    if (fileInput.current) fileInput.current.value = '';
    setFileNames('');
    setDiagrams([]);
    setDiagramVersion(version => version + 1);
    setFileError('');
  }

  async function readDiagrams(files: File[]) {
    setFileNames(files.map(file => file.name).join('、'));
    setFileError('');
    if (files.length > 2 || files.some(file => file.size > 512000)) {
      setFileError('请选择至多两张讲解图，每张不超过 500 KB。');
      return;
    }
    setReadingFile(true);
    try {
      const svgs = await Promise.all(files.map(file => file.text()));
      if (svgs.some(svg => !sanitizeSvgClient(svg))) throw new Error();
      setDiagrams(svgs);
      setDiagramVersion(version => version + 1);
    } catch {
      setFileError('讲解图读取失败，请选择有效的 SVG 文件。');
    } finally {
      setReadingFile(false);
    }
  }

  const canPrint = ready && !similar.isFetching && !readingFile && !fileError && !error;
  async function download() {
    if (dirty()) {
      setDownloadError('请先保存或撤销未提交的改动。');
      return;
    }
    setDownloadError('');
    setDownloading(true);
    const query = new URLSearchParams({ mode: 'lesson', resultId: result.id });
    if (evidence.pages.length > 1) query.set('page', String(evidence.selectedPage));
    if (similar.data?.length) query.set('practice', String(index));
    try {
      await downloadEndpoint(
        `/submissions/${encodeURIComponent(result.submissionId)}/export.pdf?${query}`,
        `${student}-${model.heading}-讲评单.pdf`,
      );
    } catch (reason) {
      setDownloadError(reason instanceof Error ? reason.message : '下载失败，请稍后重试。');
    } finally {
      setDownloading(false);
    }
  }

  function print() {
    if (dirty()) {
      setError('请先保存或撤销未提交的改动。');
      return;
    }
    if (canPrint && portal.current?.isConnected) window.print();
  }

  return (
    <ModalDialog open onClose={close} title="四页讲评与复练 (PDF)"
      description={[student, model.heading, model.topics].filter(Boolean).join(' · ')}
      footer={<>
        <Button variant="secondary" onClick={close}>取消</Button>
        <Button variant="primary" disabled={!canPrint} onClick={print}>打印 / 另存为 PDF</Button>
      </>}>
      <div className="grid gap-3 text-sm">
        <div className="flex flex-wrap items-center gap-2">
          <Button variant="secondary" disabled={downloading || similar.isFetching} onClick={() => void download()}>
            {downloading ? '正在排版…' : '下载排版 PDF'}
          </Button>
          <span className="text-xs text-[var(--ink-secondary)]">使用原题图，第 4 页倒置自检答案。</span>
        </div>
        {downloadError && <p role="alert">{downloadError}</p>}
        <p>浏览器打印请选择 A4 纸张、100% 缩放，关闭浏览器页眉页脚。</p>
        {evidence.pages.length > 1 && (
          <label>本题跨页，选择第 1 页展示的原卷页
            <select value={evidence.selectedPage} onChange={e => setPage(Number(e.target.value))}>
              {evidence.pages.map(p => <option value={p} key={p}>第 {p} 页</option>)}
            </select>
          </label>
        )}
        {similar.isError ? <div className="flex flex-wrap items-center gap-2">
          <p role="alert">迁移题读取失败，可继续打印，第 2 页将保留同类巩固区。</p>
          <Button size="sm" disabled={similar.isFetching} onClick={() => void similar.refetch()}>重试</Button>
        </div> : similar.data?.length ? <>
          <label>迁移练习
            <select className="block w-full" value={index} onChange={e => setIndex(Number(e.target.value))}>
              {similar.data.map((item, i) => (
                <option value={i} key={i}>{formatMathSummaryText(item.stemLatex)}</option>
              ))}
              <option value={-1}>同类巩固留白</option>
            </select>
          </label>
          {practice && <MathText text={practice.stemLatex} />}
          {practice?.answerLatex && <label>
            <input type="checkbox" checked={moveAnswer} onChange={e => setMoveAnswer(e.target.checked)} />
            将迁移练习答案移至第 4 页核对区
          </label>}
        </> : similar.isLoading ? <p role="status">正在读取迁移题…</p> : <p>暂无迁移题，第 2 页将保留同类巩固区。</p>}
        <div className="grid gap-2">
          <p id={fileHint} className="text-xs text-[var(--ink-secondary)]">可选，默认沿用原题图。SVG，最多 2 张，每张 ≤ 500 KB</p>
          <div className="flex flex-wrap items-center gap-2">
            <label className={buttonVariants({ className: 'focus-within:ring-2 focus-within:ring-[var(--brand)]' })}>
              选择第 3 页讲解图
              <input ref={fileInput} type="file" className="sr-only" aria-describedby={fileHint}
                disabled={readingFile} multiple accept=".svg"
                onChange={e => void readDiagrams(Array.from(e.target.files ?? []))} />
            </label>
            {(fileError || diagrams.length > 0) && (
              <Button variant="secondary" disabled={readingFile} onClick={restoreOriginalFigures}>沿用原题图</Button>
            )}
          </div>
          <span aria-live="polite" className="break-all text-xs empty:hidden">{fileNames}</span>
        </div>
        {!model.redo.hasStem && <p>缺少原题，重做时需对照原卷。</p>}
        {scan === null && <p>缺少原卷图，第 1 页改用题干与作答记录。</p>}
        {missing && <p>部分题图缺失，请对照原卷。</p>}
        {model.review.unmatched > 0 && <p>部分小问与作答未能对应，请核对分问记录。</p>}
        {lesson.solutions.some(step => !step.analysis) && <p>部分解析缺失，请在讲评时补充推导。</p>}
        {(fileError || error) ? <p role="alert">{fileError || error}</p>
          : !ready && <p role="status">正在检查字体、图片与四页版心…</p>}
      </div>
      {scan !== undefined && createPortal(
        <div ref={portal} className="lp-portal" aria-hidden="true" data-ready={canPrint || undefined}>
          <LessonPrintBody key={JSON.stringify([page, index, moveAnswer, diagramVersion])}
            model={model} scan={scan ?? undefined} diagrams={diagrams} moveAnswer={moveAnswer} />
        </div>, document.body,
      )}
    </ModalDialog>
  );
}
