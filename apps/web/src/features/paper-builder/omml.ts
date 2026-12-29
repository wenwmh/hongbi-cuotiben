import katex from 'katex';

export function xmlText(text: string) {
  return text
    .replace(/[^\t\n\r\u0020-\uD7FF\uE000-\uFFFD\u{10000}-\u{10FFFF}]/gu, '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;');
}

function mathRun(value: string, plain = false) {
  const style = plain ? '<m:rPr><m:nor/></m:rPr>' : '';
  return `<m:r>${style}<m:t xml:space="preserve">${xmlText(value)}</m:t></m:r>`;
}

function xmlAttribute(value: string) {
  return xmlText(value).replaceAll('"', '&quot;');
}

function lowerLimit(base: string, limit: string) {
  return `<m:limLow><m:e>${base}</m:e><m:lim>${limit}</m:lim></m:limLow>`;
}

function upperLimit(base: string, limit: string) {
  return `<m:limUpp><m:e>${base}</m:e><m:lim>${limit}</m:lim></m:limUpp>`;
}

function delimiter(open: string, close: string, inner: string) {
  return (
    `<m:d><m:dPr><m:begChr m:val="${xmlAttribute(open)}"/><m:endChr m:val="${xmlAttribute(close)}"/>` +
    `</m:dPr><m:e>${inner}</m:e></m:d>`
  );
}

// Read the semantic tree once. KaTeX's visual HTML repeats every expression
// and includes decorative SVGs for radicals, accents and stretchable fences.
function convert(node: Element): string {
  const children = [...node.children];
  const content = () => children.map(convert).join('');
  const arg = (i: number) => convert(children[i]);
  switch (node.localName) {
    case 'mi':
    case 'mn':
    case 'mo':
    case 'mtext':
      return mathRun(
        node.textContent ?? '',
        node.localName === 'mtext' || node.getAttribute('mathvariant') === 'normal',
      );
    case 'mspace':
      return mathRun(' ');
    case 'math':
    case 'mstyle':
    case 'mtd':
      return content();
    case 'semantics':
      return arg(0);
    case 'mrow': {
      const first = children[0];
      const last = children.at(-1);
      const left = first?.getAttribute('fence') === 'true';
      const right = last?.getAttribute('fence') === 'true';
      if (children.length < 2 || (!left && !right)) return content();
      const inside = children
        .slice(left ? 1 : 0, right ? -1 : undefined)
        .map(convert)
        .join('');
      return delimiter(left ? (first.textContent ?? '') : '', right ? (last.textContent ?? '') : '', inside);
    }
    case 'mfrac': {
      const props = node.getAttribute('linethickness') === '0px'
        ? '<m:fPr><m:type m:val="noBar"/></m:fPr>'
        : '';
      return `<m:f>${props}<m:num>${arg(0)}</m:num><m:den>${arg(1)}</m:den></m:f>`;
    }
    case 'msqrt':
      return `<m:rad><m:radPr><m:degHide m:val="1"/></m:radPr><m:deg/><m:e>${content()}</m:e></m:rad>`;
    case 'mroot':
      return `<m:rad><m:deg>${arg(1)}</m:deg><m:e>${arg(0)}</m:e></m:rad>`;
    case 'msup':
      return `<m:sSup><m:e>${arg(0)}</m:e><m:sup>${arg(1)}</m:sup></m:sSup>`;
    case 'msub':
      return `<m:sSub><m:e>${arg(0)}</m:e><m:sub>${arg(1)}</m:sub></m:sSub>`;
    case 'msubsup':
      return `<m:sSubSup><m:e>${arg(0)}</m:e><m:sub>${arg(1)}</m:sub><m:sup>${arg(2)}</m:sup></m:sSubSup>`;
    case 'mover': {
      const mark = children[1].textContent;
      if (node.getAttribute('accent') === 'true') {
        if (mark === '‾') {
          return `<m:bar><m:barPr><m:pos m:val="top"/></m:barPr><m:e>${arg(0)}</m:e></m:bar>`;
        }
        if (mark && [...mark].length === 1) {
          const char = mark === '→' ? '\u20d7' : mark;
          return `<m:acc><m:accPr><m:chr m:val="${xmlAttribute(char)}"/></m:accPr><m:e>${arg(0)}</m:e></m:acc>`;
        }
      }
      return upperLimit(arg(0), arg(1));
    }
    case 'munder':
      return lowerLimit(arg(0), arg(1));
    case 'munderover':
      return upperLimit(lowerLimit(arg(0), arg(1)), arg(2));
    case 'mtable': {
      const columns = Math.max(0, ...children.map((row) => row.children.length));
      if (!columns) throw new Error('Empty math table');
      if (columns === 1) {
        const lines = children.map((row) => `<m:e>${row.children.length ? convert(row.children[0]) : ''}</m:e>`);
        return `<m:eqArr>${lines.join('')}</m:eqArr>`;
      }
      const rows = children.map((row) => {
        const cells = [...row.children].map((cell) => `<m:e>${convert(cell)}</m:e>`);
        return `<m:mr>${cells.join('')}${'<m:e/>'.repeat(columns - cells.length)}</m:mr>`;
      });
      return `<m:m>${rows.join('')}</m:m>`;
    }
    default:
      throw new Error('Unsupported math element');
  }
}

// Annotation-only and raw TeX previews can use the same conversion path.
export function toOmml(tex: string, math?: Element | null): string | null {
  try {
    if (!math?.querySelector('semantics > :first-child:not(annotation)')) {
      if (!tex || tex.length > 8000) return null;
      const html = katex.renderToString(tex, {
        output: 'mathml',
        throwOnError: true,
        strict: false,
        trust: false,
        maxExpand: 200,
        maxSize: 12,
      });
      math = new DOMParser().parseFromString(html, 'text/html').querySelector('math');
    }
    const body = math && convert(math);
    return body ? `<m:oMath>${body}</m:oMath>` : null;
  } catch {
    return null;
  }
}
