import { triggerBlobDownload } from '@/lib/api';
import { formatMathSummaryText } from '@/components/MathText';
import { docxArchive } from './docxArchive';

const office = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const relationships = 'http://schemas.openxmlformats.org/package/2006/relationships';
const drawing = 'http://schemas.openxmlformats.org/drawingml/2006';

async function asPng(element: SVGSVGElement | HTMLImageElement) {
  const image = new Image();
  if (element instanceof SVGSVGElement) {
    const svg = new XMLSerializer().serializeToString(element);
    image.src = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg);
  } else {
    image.src = element.src;
  }
  await image.decode();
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

function paragraph(text: string, bold = false, center = false) {
  const escaped = text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
  return (
    '<w:p><w:pPr><w:spacing w:after="150"/>' +
    (center ? '<w:jc w:val="center"/>' : '') +
    '</w:pPr>' +
    '<w:r><w:rPr><w:rFonts w:eastAsia="宋体"/>' +
    (bold ? '<w:b/><w:sz w:val="28"/>' : '<w:sz w:val="23"/>') +
    '</w:rPr>' +
    '<w:t xml:space="preserve">' +
    escaped +
    '</w:t></w:r></w:p>'
  );
}

function picture(id: number, width: number, height: number) {
  const size = 'cx="' + width * 2100 + '" cy="' + height * 2100 + '"';
  return (
    '<w:p><w:r><w:drawing><wp:inline><wp:extent ' +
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
    '</wp:inline></w:drawing></w:r></w:p>'
  );
}

export async function downloadWord(sheet: HTMLElement, title: string) {
  const page = sheet.cloneNode(true) as HTMLElement;
  page.querySelectorAll('.no-print,.lucide').forEach((e) => e.remove());
  page.querySelectorAll('.katex').forEach((el) => {
    const tex = el.querySelector('annotation')?.textContent ?? '';
    el.replaceWith(formatMathSummaryText('$' + tex + '$') || tex);
  });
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
    const figures = [...block.querySelectorAll<SVGSVGElement | HTMLImageElement>('svg,img')];
    figures.forEach((el) => el.remove());
    block.querySelectorAll('div,li,p,br').forEach((el) => el.append('　'));
    const text = (block.textContent ?? '').trim().replace(/　+/g, '　');
    parts.push(paragraph(text, block.matches('h1,h2'), block.matches('h1,.hb-sub,.hb-binding')));
    for (const figure of figures) {
      const id = images.length + 1;
      const png = await asPng(figure);
      const path = 'media/figure' + id + '.png';
      entries.set('word/' + path, png.bytes);
      images.push('<Relationship Id="img' + id + '" Type="' + office + '/image" Target="' + path + '"/>');
      parts.push(picture(id, png.width, png.height));
    }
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
    '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:r="' +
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
