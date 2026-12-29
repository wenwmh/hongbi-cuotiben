import type { ReactNode } from 'react';
import { Check, CircleDashed, Contrast, X } from 'lucide-react';
import { useBrand } from '@/lib/brand';
import { MathText } from '@/components/MathText';
import type { LessonPrintModel } from './lessonModel';
import { LessonFigures } from './LessonFigures';
import type { LessonScan } from './scan';
import './paper.css';
import './sections.css';

type Model = LessonPrintModel & { brandName: string };
type Card = Model['main'];
const titles = ['原卷批注', '逐问讲评', '解法精讲', '独立重做'];

function Page({ model, number, subtitle, children }: {
  model: Model; number: number; subtitle: string; children: ReactNode;
}) {
  const { main, student, batch, heading, topics } = model;
  const index = '0' + number;
  return (
    <section className="lp-page" aria-label={titles[number - 1]}>
      <header>
        <b>{model.brandName}</b>
        <span>{batch}</span>
        <strong>{student}</strong>
      </header>
      <div className="lp-heading">
        <h1>{index}　{titles[number - 1]}</h1>
        <span>{subtitle}</span>
        <div className="lp-score">
          {main.max === 0 ? (number === 4 ? '目标：独立掌握' : <Badge card={main} />)
            : number === 4 ? <>目标 <b>{main.max}</b> 分</>
            : <><b>{main.score ?? '待核对'}</b> / {main.max} 分</>}
        </div>
      </div>
      <div className="lp-content">{children}</div>
      <footer>
        <span>{[heading, topics].filter(Boolean).join(' · ')}</span>
        <div><b>{index}</b> / 04</div>
      </footer>
    </section>
  );
}

function Badge({ card }: { card: Card }) {
  const Icon = { full: Check, partial: Contrast, lost: X, pending: CircleDashed }[card.tone];
  return (
    <span className="lp-badge" data-grade={card.tone}>
      {card.max === 0 ? { full: '✓', partial: '△', lost: '✕', pending: '○' }[card.tone] : <Icon size={14} strokeWidth={2.6} />}
      {' '}{card.text} {card.max > 0 && card.score != null && <b>{card.score} / {card.max}</b>}
    </span>
  );
}

function Stem({ model }: { model: Model }) {
  const { question, figures, hasStem } = model.redo;
  return (
    <div className="lp-stem">
      <b>{model.heading}</b>
      {!hasStem && <p>请对照原卷题干，先写出已知条件和所求。</p>}
      {question.map((block, i) => (
        <div key={i}>
          {block.label && <strong>{block.label}　</strong>}
          {block.stem && <MathText text={block.stem} />}
          {block.options && <p><MathText text={block.options} /></p>}
        </div>
      ))}
      <LessonFigures items={figures} />
    </div>
  );
}

function Original({ model, scan }: { model: Model; scan?: LessonScan }) {
  const { evidence, main, review } = model;
  const work = main.work || review.cards.filter(card => card.work).map(card => card.label + ' ' + card.work).join('\n');
  return (
    <Page model={model} number={1} subtitle={[model.heading, model.topics].filter(Boolean).join(' · ')}>
      <div className="lp-strip">
        {review.cards.map((card, i) => <span key={i}>{card.label} <Badge card={card} /></span>)}
      </div>
      <div className="lp-original">
        <div className="lp-paper">
          {scan ? (
            <div className="lp-scan">
              <img src={scan.url} alt="原卷作答" />
              <svg aria-hidden="true" viewBox={'0 0 ' + scan.width + ' ' + scan.height}>
                {scan.polygons.map((points, i) => (
                  <polygon key={i} points={points} vectorEffect="non-scaling-stroke" />
                ))}
              </svg>
            </div>
          ) : <Stem model={model} />}
          {(!scan || scan.slice) && work && <div className="lp-work"><h2>作答记录</h2><MathText text={work} /></div>}
        </div>
        <aside>
          {scan && <p>{scan.slice ? '作答切片' : '原卷第 ' + evidence.selectedPage + ' 页'}</p>}
          <h2>{main.tone === 'full' ? '解题核对' : main.max ? '失分定位' : '重点核对'}</h2>
          <b>{evidence.focus.label}</b>
          {evidence.focus.tag && <p>{evidence.focus.tag}</p>}
          <p><MathText text={evidence.diagnosis} emptyFallback="对照第 2 页，逐步核实得分依据。" /></p>
        </aside>
      </div>
    </Page>
  );
}

function Line({ label, text }: { label: string; text?: string }) {
  if (!text) return null;
  return <div className="lp-line"><b>{label}</b><MathText text={text} /></div>;
}

function Review({ model, moveAnswer }: { model: Model; moveAnswer: boolean }) {
  const { main, review: { cards, practice } } = model;
  return (
    <Page model={model} number={2} subtitle={main.max ? '得分依据与下一步' : '掌握情况与下一步'}>
      <div className="lp-cards">
        {cards.map((card, i) => (
          <div className="lp-card" data-grade={card.tone} key={i}>
            <h2>
              <span>{card.label}　{card.title && card.title.length <= 58 ? <MathText text={card.title} /> : card.tag}</span>
              <Badge card={card} />
            </h2>
            <Line label={card.tone === 'full' ? '做对了' : card.max ? '失分处' : '需核对'}
              text={card.comment || card.work || card.tag || card.text} />
            <Line label={card.tone === 'full' ? '核对结论' : '正解'}
              text={card.answer || '对照第 3 页，核查每一步的依据。'} />
            {card.steps.map((step, j) => (
              <Line key={j} label={step.maxScore ? step.score + ' / ' + step.maxScore : '步骤'}
                text={[step.step, step.note].filter(Boolean).join(' · ')} />
            ))}
          </div>
        ))}
      </div>
      <div className="lp-summary">
        <h2>总评与下一步</h2>
        {cards[0] !== main && <Line label="总评" text={main.comment} />}
        {cards[0] !== main && main.steps.map((step, i) => (
          <Line key={i} label={step.maxScore ? step.score + ' / ' + step.maxScore : '步骤'}
            text={[step.step, step.note].filter(Boolean).join(' · ')} />
        ))}
        {(main.tag || model.topics) && (
          <div className="lp-line"><b>归类</b><span className="lp-topics">{main.tag || model.topics}</span></div>
        )}
        <Line label="复盘" text={main.tone === 'full' ? '换一种方法检验结论，写出两种方法共用的条件。'
          : '圈出第一处错误，在重做时补写这一步用到的条件或定理。'} />
      </div>
      <div className="lp-practice">
        <h2>{practice ? '同考点迁移练习' : '同类巩固 · 反思留白'}</h2>
        <MathText text={practice?.stemLatex || '如果改变其中一个条件，原来的方法还能用吗？写下需要调整的一步。'} />
        <div className="lp-space" />
        {practice?.answerLatex && !moveAnswer &&
          <div className="lp-check">自检　<MathText text={practice.answerLatex} /></div>}
      </div>
    </Page>
  );
}

function Explanation({ model, diagrams }: { model: Model; diagrams?: string[] }) {
  const { lesson, evidence, main } = model;
  const figures = diagrams?.length
    ? diagrams.map((svg, i) => ({ svg, label: lesson.figures[i]?.label || '讲解图' }))
    : lesson.figures;
  return (
    <Page model={model} number={3} subtitle={model.topics || '规范推导与关键依据'}>
      <div className={'lp-explain' + (figures.length ? ' lp-columns' : '')}>
        <div>
          {lesson.solutions.map((step, i) => (
            <div className="lp-step" key={i}>
              <h2>{step.label}　<MathText text={step.title} emptyFallback="解题思路" /></h2>
              {step.analysis && <MathText text={step.analysis} />}
              {step.answer && step.answer !== step.analysis &&
                <div className="lp-result"><MathText text={step.answer} /></div>}
              {step.isProof && (step.analysis || step.answer) && <span className="float-right">□</span>}
              {!step.analysis && !step.answer && <p>请在这里补写推导依据。</p>}
            </div>
          ))}
        </div>
        <LessonFigures items={figures} explain />
      </div>
      <div className="lp-note">
        <h2>{main.tone === 'full' ? '思路复盘' : '易错点批注'} · {evidence.focus.label}</h2>
        <MathText text={evidence.focus.comment || main.comment || evidence.focus.tag}
          emptyFallback="逐行核对条件、运算与结论，在旁边标出所用的依据。" />
      </div>
    </Page>
  );
}

function Redo({ model, moveAnswer }: { model: Model; moveAnswer: boolean }) {
  const answers = model.lesson.solutions.filter(s => s.label !== '整题')
    .map(s => s.label + ' ' + (s.answer && !s.isProof ? s.answer : '见第 3 页'));
  const key = answers.join('　') || (model.lesson.solutions[0].isProof ? '见第 3 页' : model.main.answer);
  return (
    <Page model={model} number={4} subtitle="整题复练卷">
      <Stem model={model} />
      <div className="lp-write">
        <h2>解：<span>□ 独立完成</span></h2>
        <div className="lp-rules">
          {Array.from({ length: 13 }, (_, i) => <div key={i} />)}
        </div>
      </div>
      <div className="lp-sign">
        <span>自评　□ 完全掌握　 □ 需看图提示　 □ 再练一题</span>
        <span>用时 ____ 分</span><span>老师复核 __________</span>
      </div>
      <div className="lp-check">
        核对　<MathText text={key && key.length <= 150 ? key : '见第 3 页'} />
        {moveAnswer && model.review.practice?.answerLatex &&
          <>　迁移练习　<MathText text={model.review.practice.answerLatex} /></>}
      </div>
    </Page>
  );
}

export function LessonPrintBody({ model: lesson, scan, diagrams, moveAnswer = false }: {
  model: LessonPrintModel; scan?: LessonScan; diagrams?: string[]; moveAnswer?: boolean;
}) {
  const brand = useBrand();
  const model = { ...lesson, brandName: brand.name };
  return (
    <div className="lp-book" lang="zh-CN">
      <Original model={model} scan={scan} />
      <Review model={model} moveAnswer={moveAnswer} />
      <Explanation model={model} diagrams={diagrams} />
      <Redo model={model} moveAnswer={moveAnswer} />
    </div>
  );
}
