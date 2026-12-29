import { triggerBlobDownload } from '@/lib/api';
import { formatMathSummaryText, parseMathSegments } from '@/components/MathText';
import { toOmml, xmlText } from './omml';
import { docxArchive } from './docxArchive';

const office = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const relationships = 'http://schemas.openxmlformats.org/package/2006/relationships';
const drawing = 'http://schemas.openxmlformats.org/drawingml/2006';

function validSize(width: number, height: number) {
  return Number.isFinite(width) && Number.isFinite(height) && width > 0 && height > 0;
}

export function printableSvg(element: SVGSVGElement) {
  const svg = element.cloneNode(true) as SVGSVGElement;
  const box = element
    .getAttribute('viewBox')
    ?.trim()
    .split(/[\s,]+/)
    .map(Number);
  const rect = element.getBoundingClientRect();
  let width = rect.width;
  let height = rect.height;
  if (box?.length === 4 && validSize(box[2], box[3])) {
    width = box[2];
    height = box[3];
  } else if (!validSize(width, height)) {
    width = Number(element.getAttribute('width'));
    height = Number(element.getAttribute('height'));
  }
  if (!validSize(width, height)) throw new Error('题图尺寸无效，请先校题或重新绘制');
  svg.removeAttribute('xmlns');
  svg.setAttributeNS('http://www.w3.org/2000/xmlns/', 'xmlns', 'http://www.w3.org/2000/svg');
  svg.setAttribute('width', String(Math.max(1, Math.round(width))));
  svg.setAttribute('height', String(Math.max(1, Math.round(height))));
  return new XMLSerializer().serializeToString(svg);
}

async function asPng(element: SVGSVGElement | HTMLImageElement) {
  const image = new Image();
  image.src =
    element instanceof SVGSVGElement
      ? 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(printableSvg(element))
      : element.src;
  try {
    await image.decode();
  } catch {
    throw new Error('题图加载失败，请检查原图后重新导出 Word');
  }
  if (!validSize(image.naturalWidth, image.naturalHeight)) throw new Error('题图尺寸无效，请检查原图');
  const canvas = document.createElement('canvas');
  const scale = Math.min(1024 / image.naturalWidth, 768 / image.naturalHeight);
  canvas.width = Math.max(1, Math.round(image.naturalWidth * scale));
  canvas.height = Math.max(1, Math.round(image.naturalHeight * scale));
  const context = canvas.getContext('2d');
  if (!context) throw new Error('无法转换题图');
  context.drawImage(image, 0, 0, canvas.width, canvas.height);
  const blob = await new Promise<Blob>((resolve, reject) =>
    canvas.toBlob((b) => (b ? resolve(b) : reject(new Error('无法转换题图')))),
  );
  return { bytes: new Uint8Array(await blob.arrayBuffer()), width: canvas.width, height: canvas.height };
}

function textRun(text: string, bold = false) {
  return (
    '<w:r><w:rPr><w:rFonts w:eastAsia="宋体"/>' +
    (bold ? '<w:b/><w:sz w:val="28"/>' : '<w:sz w:val="23"/>') +
    '</w:rPr><w:t xml:space="preserve">' + xmlText(text) + '</w:t></w:r>'
  );
}

function wrapParagraph(runs: string, center: boolean) {
  return (
    '<w:p><w:pPr><w:spacing w:after="150"/>' +
    (center ? '<w:jc w:val="center"/>' : '') +
    '</w:pPr>' + runs + '</w:p>'
  );
}

export function paragraph(text: string, bold = false, center = false) {
  return wrapParagraph(textRun(text, bold), center);
}

function picture(id: number, width: number, height: number) {
  const size = 'cx="' + width * 2100 + '" cy="' + height * 2100 + '"';
  return (
    '<w:r><w:drawing><wp:inline><wp:extent ' +
    size +
    '/>' +
    '<wp:docPr id="' +
    id +
    '" name="Figure ' +
    id +
    '"/><a:graphic><a:graphicData uri="' +
    drawing +
    '/picture">' +
    '<pic:pic><pic:nvPicPr><pic:cNvPr id="' +
    id +
    '" name="Figure"/><pic:cNvPicPr/></pic:nvPicPr>' +
    '<pic:blipFill><a:blip r:embed="img' +
    id +
    '"/><a:stretch><a:fillRect/></a:stretch></pic:blipFill>' +
    '<pic:spPr><a:xfrm><a:off x="0" y="0"/><a:ext ' +
    size +
    '/></a:xfrm>' +
    '<a:prstGeom prst="rect"><a:avLst/></a:prstGeom></pic:spPr></pic:pic></a:graphicData></a:graphic>' +
    '</wp:inline></w:drawing></w:r>'
  );
}

export async function downloadWord(sheet: HTMLElement, title: string) {
  if (sheet.querySelector('[data-slot="question-figure-error"]')) {
    throw new Error('试卷中有缺失题图，请校题后再导出 Word');
  }
  const page = sheet.cloneNode(true) as HTMLElement;
  // Detached SVG clones lose their layout bounds. Rasterize the corresponding live nodes.
  const originals = new Map<Element, SVGSVGElement | HTMLImageElement>();
  const live = sheet.querySelectorAll<SVGSVGElement | HTMLImageElement>('svg,img');
  page.querySelectorAll('svg,img').forEach((copy, i) => originals.set(copy, live[i]));
  page.querySelectorAll('.no-print,.lucide').forEach((e) => e.remove());
  const entries = new Map<string, string | Uint8Array<ArrayBuffer>>();
  const images: string[] = [];
  const parts: string[] = [];
  for (const block of page.querySelectorAll(':scope > :not(section),section > h2,section > article')) {
    if (block instanceof HTMLTableElement) {
      parts.push(
        '<w:tbl><w:tblPr><w:tblBorders>' +
          ['top', 'bottom', 'left', 'right', 'insideH', 'insideV']
            .map((side) => '<w:' + side + ' w:val="single" w:sz="4"/>')
            .join('') +
          '</w:tblBorders></w:tblPr>',
      );
      for (const row of block.rows) {
        parts.push('<w:tr>');
        for (const cell of row.cells)
          parts.push('<w:tc>' + paragraph(cell.textContent ?? '', false, true) + '</w:tc>');
        parts.push('</w:tr>');
      }
      parts.push('</w:tbl>');
      continue;
    }
    const bold = block.matches('h1,h2');
    const center = block.matches('h1,.hb-sub,.hb-binding');
    let runs: string[] = [];
    function flush() {
      if (runs.length) parts.push(wrapParagraph(runs.join(''), center));
      runs = [];
    }
    function mathRun(tex: string, math?: Element | null) {
      return toOmml(tex, math) ?? textRun(formatMathSummaryText(tex).replace(/\\(?=[A-Za-z])/g, ''), bold);
    }
    async function visit(node: Node): Promise<void> {
      if (node.nodeType === Node.TEXT_NODE) {
        const value = node.textContent ?? '';
        if (!value.trim() && /[\r\n]/.test(value)) return;
        if (!/[\\$^_]/.test(value)) {
          runs.push(textRun(value, bold));
          return;
        }
        for (const segment of parseMathSegments(value)) {
          runs.push(segment.type === 'text' ? textRun(segment.value, bold) : mathRun(segment.value));
        }
        return;
      }
      if (!(node instanceof Element)) return;
      if (node.matches('.katex,math')) {
        const tex = node.querySelector('annotation[encoding="application/x-tex"],annotation')?.textContent ?? '';
        const math = node.matches('math') ? node : node.querySelector('math');
        runs.push(mathRun(tex || node.textContent || '', math));
        return;
      }
      if (node instanceof SVGSVGElement || node instanceof HTMLImageElement) {
        const id = images.length + 1;
        const png = await asPng(originals.get(node) ?? node);
        const path = 'media/figure' + id + '.png';
        entries.set('word/' + path, png.bytes);
        images.push('<Relationship Id="img' + id + '" Type="' + office + '/image" Target="' + path + '"/>');
        runs.push(picture(id, png.width, png.height));
        return;
      }
      const boundary = node.matches('li,p,br,.hb-answer > div');
      if (boundary) flush();
      for (const child of node.childNodes) await visit(child);
      if (node.matches('.hb-number,li > span:first-child')) runs.push(textRun('　'));
      if (boundary) flush();
    }
    await visit(block);
    flush();
  }
  entries.set(
    '[Content_Types].xml',
    '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
      '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
      '<Default Extension="png" ContentType="image/png"/>' +
      '<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>',
  );
  entries.set(
    '_rels/.rels',
    '<Relationships xmlns="' +
      relationships +
      '"><Relationship Id="doc" Type="' +
      office +
      '/officeDocument" Target="word/document.xml"/></Relationships>',
  );
  entries.set(
    'word/_rels/document.xml.rels',
    '<Relationships xmlns="' + relationships + '">' + images.join('') + '</Relationships>',
  );
  entries.set(
    'word/document.xml',
    '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" ' +
      'xmlns:m="http://schemas.openxmlformats.org/officeDocument/2006/math" xmlns:r="' +
      office +
      '" xmlns:a="' +
      drawing +
      '/main" xmlns:pic="' +
      drawing +
      '/picture" xmlns:wp="' +
      drawing +
      '/wordprocessingDrawing"><w:body>' +
      parts.join('') +
      '<w:sectPr><w:pgSz w:w="11906" w:h="16838"/><w:pgMar w:top="960" w:bottom="960" w:left="960" w:right="960"/></w:sectPr></w:body></w:document>',
  );
  triggerBlobDownload(docxArchive(entries), title + '.docx');
}
