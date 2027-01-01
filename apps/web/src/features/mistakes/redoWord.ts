import { parseMathSegments } from '@/components/MathText';
import { normalizeDisplayChoiceOptions } from '@/components/choiceOptions';
import { resolveOptionFigureUrl, resolvePartFigure } from '@/components/optionFigureUrl';
import { isMathVectorFigureKind } from '@/lib/format';
import { docxArchive } from '../paper-builder/docxArchive';
import { toOmml, xmlText } from '../paper-builder/omml';
import { paragraph } from '../paper-builder/word';
import type { HistoryRow } from './assessment';
import { prepareFigure, picture } from './redoFigures';

const office = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const relations = 'http://schemas.openxmlformats.org/package/2006/relationships';
const word = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';
const drawing = 'http://schemas.openxmlformats.org/drawingml/2006';
const content = 'application/vnd.openxmlformats-officedocument.wordprocessingml';

function textRun(value: string) {
  return '<w:r><w:rPr><w:rFonts w:eastAsia="宋体"/><w:sz w:val="24"/></w:rPr>' +
    value.split(/\r?\n/).map(line => '<w:t xml:space="preserve">' + xmlText(line) + '</w:t>').join('<w:br/>') +
    '</w:r>';
}

function questionLine(label: string, text: string) {
  const body = parseMathSegments(text).map(({ type, value }) =>
    type === 'text' ? textRun(value) : toOmml(value) ?? textRun(value),
  );
  return '<w:p><w:pPr><w:keepLines/><w:spacing w:before="120" w:after="80"/></w:pPr>' +
    textRun(label + '　') + body.join('') + '</w:p>';
}

export interface RedoScope {
  className: string;
  period: string;
  range: string[];
  source: string;
  topic: string;
  includeUndated?: boolean;
}

export function scopeTitle(scope: RedoScope) {
  const [from, to] = scope.range;
  const dates = from ? `（${from} 至 ${to} 前）` : '';
  return [
    scope.period + dates,
    scope.includeUndated && from ? '含无日期错题' : '',
    scope.source === '全部' ? '全部来源' : scope.source,
    scope.topic,
  ].filter(Boolean).join(' · ');
}

export async function redoWord(
  name: string, scope: RedoScope, questions: HistoryRow[], onMissingFigure?: (questionNo: number) => void,
) {
  const files = new Map<string, string | Uint8Array<ArrayBuffer>>();
  const links = [`<Relationship Id="header" Type="${office}/header" Target="header1.xml"/>`];
  const body = [paragraph('错题二刷练习卷', true, true), paragraph(`姓名　${name}　　　　共 ${questions.length} 题　　　　日期　____________`)];
  async function figure(
    questionNo: number, svg: string | null | undefined, vectorOnly: boolean, imageUrl: () => string | null | undefined,
  ) {
    let png;
    try {
      png = await prepareFigure(svg, vectorOnly ? null : imageUrl(), vectorOnly);
    } catch {
      body.push(paragraph(`[第 ${questionNo} 题配图待补全或加载失败，请核对原题]`));
      onMissingFigure?.(questionNo);
      return;
    }
    const id = links.length;
    const path = 'media/figure' + id + '.png';
    files.set('word/' + path, png.bytes);
    links.push(`<Relationship Id="img${id}" Type="${office}/image" Target="${path}"/>`);
    body.push(picture(id, png.width, png.height));
  }

  for (const [index, q] of questions.entries()) {
    if (!q.stemLatex?.trim() && !q.parts?.length && !q.figureSvg && !q.figureImageUrl &&
      !q.hasFigureImage && (!q.figureKind || q.figureKind === 'none')) {
      throw new Error(`${name}的第 ${q.questionNo} 题缺少题干，请先补全题目`);
    }
    const sections = [q, ...(q.parts ?? [])];
    for (const section of sections) {
      const part = 'partNo' in section ? section : undefined;
      const label = part ? part.partNo : (index + 1) + '.';
      body.push(questionLine(label, section.stemLatex));
      const partFigure = part && resolvePartFigure(part, q.figureKind, q.paperId, q.paperQuestionId);
      const vectorOnly = isMathVectorFigureKind(part ? partFigure?.partKind : q.figureKind);
      const image = part ? partFigure?.imageUrl : q.figureImageUrl;
      const svg = section.figureSvg;
      const { options } = normalizeDisplayChoiceOptions({ ...section, hasFigure: !!(image || svg) });
      const kind = section.figureKind;
      const ownFigure = kind && kind !== 'none' && !options.some(o => o.figureImageKey || o.figureSvg)
        && (part || !q.parts?.length);
      const needsFigure = image || svg || ownFigure || section.optionLayout === 'in_stem_figure'
        || (part ? part.figureImageKey : q.hasFigureImage);
      if (needsFigure) {
        await figure(index + 1, svg, vectorOnly, () => !part && svg && q.figureMode === 'svg' ? null : image);
      }
      for (const option of options) {
        body.push(questionLine(option.key + '.', option.contentLatex));
        if (!option.figureImageKey && !option.figureSvg && option.contentLatex) continue;
        await figure(index + 1, option.figureSvg, vectorOnly, () => resolveOptionFigureUrl({
          optionKey: option.key, figureImageKey: option.figureImageKey, partId: part?.id,
          questionId: q.questionId, paperId: q.paperId, paperQuestionId: q.paperQuestionId,
          figureImageUrl: q.figureImageUrl,
        }));
      }
      if (part || !q.parts?.length) {
        const space = options.length ? 960 : 2400;
        body.push(`<w:p><w:pPr><w:spacing w:line="${space}" w:lineRule="exact"/></w:pPr></w:p>`);
      }
    }
  }

  files.set('[Content_Types].xml', `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
    <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
    <Default Extension="png" ContentType="image/png"/>
    <Override PartName="/word/document.xml" ContentType="${content}.document.main+xml"/>
    <Override PartName="/word/header1.xml" ContentType="${content}.header+xml"/>
  </Types>`);
  files.set('_rels/.rels', `<Relationships xmlns="${relations}">
    <Relationship Id="doc" Type="${office}/officeDocument" Target="word/document.xml"/>
  </Relationships>`);
  files.set('word/_rels/document.xml.rels', `<Relationships xmlns="${relations}">${links.join('')}</Relationships>`);
  const heading = [scope.className, name, scopeTitle(scope)].join('　');
  files.set('word/header1.xml', `<w:hdr xmlns:w="${word}">${paragraph(heading)}</w:hdr>`);
  files.set('word/document.xml', `<w:document xmlns:w="${word}" xmlns:r="${office}"
    xmlns:m="http://schemas.openxmlformats.org/officeDocument/2006/math" xmlns:a="${drawing}/main"
    xmlns:pic="${drawing}/picture" xmlns:wp="${drawing}/wordprocessingDrawing">
    <w:body>${body.join('')}
      <w:sectPr>
        <w:headerReference w:type="default" r:id="header"/>
        <w:pgSz w:w="11906" w:h="16838"/>
        <w:pgMar w:top="1560" w:bottom="1080" w:left="1200" w:right="1200" w:header="520" w:footer="480" w:gutter="0"/>
      </w:sectPr>
    </w:body>
  </w:document>`);
  return docxArchive(files);
}
