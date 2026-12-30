import { sanitizeSvgClient } from '@/components/SvgFigure';
import { printableSvg } from '../paper-builder/word';

export async function prepareFigure(svg?: string | null, url?: string | null, vectorOnly = false) {
  const image = new Image();
  if (url && !vectorOnly) {
    const source = new URL(url, window.location.origin);
    if (source.origin !== window.location.origin || !source.pathname.startsWith('/api/')) {
      throw new Error('题图地址无效，请先校题');
    }
    image.src = source.href;
  } else {
    const safe = svg && sanitizeSvgClient(svg);
    if (!safe) throw new Error('缺少可打印的矢量图，请先校题');
    const element = new DOMParser().parseFromString(safe, 'image/svg+xml').querySelector('svg');
    if (!element) throw new Error('无法解析题图');
    image.src = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(printableSvg(element));
  }
  try {
    await image.decode();
  } catch {
    throw new Error('题图加载失败，请检查原题后重新导出');
  }
  if (!image.naturalWidth || !image.naturalHeight) throw new Error('题图尺寸无效');
  const scale = Math.min(1200 / image.naturalWidth, 800 / image.naturalHeight);
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(image.naturalWidth * scale));
  canvas.height = Math.max(1, Math.round(image.naturalHeight * scale));
  const context = canvas.getContext('2d');
  if (!context) throw new Error('无法转换题图');
  context.drawImage(image, 0, 0, canvas.width, canvas.height);
  const png = await new Promise<Blob>((resolve, reject) => {
    canvas.toBlob(blob => blob ? resolve(blob) : reject(new Error('题图转换失败')), 'image/png');
  });
  return { bytes: new Uint8Array(await png.arrayBuffer()), width: canvas.width, height: canvas.height };
}

export function picture(id: number, width: number, height: number) {
  const extent = `cx="${width * 2600}" cy="${height * 2600}"`;
  return `<w:p><w:r><w:drawing><wp:inline>
    <wp:extent ${extent}/><wp:docPr id="${id}" name="题图 ${id}"/>
    <a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture">
      <pic:pic>
        <pic:nvPicPr><pic:cNvPr id="${id}" name="题图"/><pic:cNvPicPr/></pic:nvPicPr>
        <pic:blipFill><a:blip r:embed="img${id}"/><a:stretch><a:fillRect/></a:stretch></pic:blipFill>
        <pic:spPr><a:xfrm><a:off x="0" y="0"/><a:ext ${extent}/></a:xfrm>
          <a:prstGeom prst="rect"><a:avLst/></a:prstGeom>
        </pic:spPr>
      </pic:pic>
    </a:graphicData></a:graphic>
  </wp:inline></w:drawing></w:r></w:p>`;
}
