import { expect, it, vi } from 'vitest';
import { downloadWord, paragraph, printableSvg } from './word';
import { checkPrintImages } from './usePaperBuilder';

it('Word 段落去除非法 XML 控制符，保留合法换行与数学字符', () => {
  const text = paragraph('a\u0000\u0001\u0008\u000b\u000c\u000e\u001f\n\t𝑥 < y & z');
  expect(text).toContain('a\n\t𝑥 &lt; y &amp; z');
  expect(
    new DOMParser()
      .parseFromString('<doc xmlns:w="w">' + text + '</doc>', 'application/xml')
      .querySelector('parsererror'),
  ).toBeNull();
});

it('SVG 序列化补命名空间并用 viewBox 或布局尺寸，拒绝无尺寸图', () => {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '0, 0, 240.4, 127.6');
  const xml = printableSvg(svg);
  expect(xml.match(/xmlns=/g)).toHaveLength(1);
  expect(xml).toContain('width="240"');
  expect(xml).toContain('height="128"');
  expect(svg.hasAttribute('width')).toBe(false);
  svg.removeAttribute('viewBox');
  expect(() => printableSvg(svg)).toThrow(/尺寸无效/);
  vi.spyOn(svg, 'getBoundingClientRect').mockReturnValue({ width: 100.2, height: 200.8 } as DOMRect);
  expect(printableSvg(svg)).toContain('height="201"');
});

it('PDF 逐张检查解码，容忍已载入图的 decode 拒绝，拦截确实缺图的试卷', async () => {
  const sheet = document.createElement('div');
  const image = document.createElement('img');
  image.decode = vi.fn().mockRejectedValue(new Error('decode'));
  sheet.append(image);
  await expect(checkPrintImages(sheet)).rejects.toThrow(/题图加载失败/);
  Object.defineProperties(image, {
    complete: { value: true },
    naturalWidth: { value: 320 },
    naturalHeight: { value: 160 },
  });
  await expect(checkPrintImages(sheet)).resolves.toBeUndefined();
  sheet.insertAdjacentHTML('beforeend', '<div data-slot="question-figure-error"></div>');
  await expect(checkPrintImages(sheet)).rejects.toThrow(/缺失题图/);
  await expect(downloadWord(sheet, '周练')).rejects.toThrow(/缺失题图/);
});
