export async function exportWorksheetPdf(container: HTMLElement, filename: string): Promise<void> {
  if (typeof document !== 'undefined' && 'fonts' in document) {
    await document.fonts.ready;
  }

  const [{ domToCanvas }, { jsPDF }] = await Promise.all([
    import('modern-screenshot'),
    import('jspdf'),
  ]);

  const pageWidthMm = 210;
  const pageHeightMm = 297;
  const marginXMm = 14;
  const marginTopMm = 14;
  const marginBottomMm = 16;
  const contentWidthMm = pageWidthMm - marginXMm * 2;
  const usableHeightMm = pageHeightMm - marginTopMm - marginBottomMm;
  const blockGapMm = 4;
  const scale = 2.5;

  // 在固定标准 A4 宽度（720px）的离屏容器里克隆排版，确保窄窗口下导出的字号与换行始终一致
  const host = document.createElement('div');
  host.style.position = 'fixed';
  host.style.left = '-10000px';
  host.style.top = '0';
  host.style.width = '720px';
  host.style.background = '#ffffff';
  host.style.pointerEvents = 'none';
  const clone = container.cloneNode(true) as HTMLElement;
  clone.style.width = '720px';
  clone.style.maxWidth = '720px';
  clone.style.margin = '0';
  host.appendChild(clone);
  document.body.appendChild(host);

  try {
    const headerEl = clone.querySelector<HTMLElement>('[data-worksheet-header]');
    const itemEls = Array.from(clone.querySelectorAll<HTMLElement>('[data-worksheet-item]'));
    const blocks: HTMLElement[] = [
      ...(headerEl ? [headerEl] : []),
      ...itemEls,
    ];
    const targets = blocks.length > 0 ? blocks : [clone];

    const doc = new jsPDF({
      orientation: 'portrait',
      unit: 'mm',
      format: 'a4',
      compress: true,
    });

    let cursorY = marginTopMm;

    for (const el of targets) {
      const canvas = await domToCanvas(el, {
        scale,
        backgroundColor: '#ffffff',
      });
      if (canvas.width === 0 || canvas.height === 0) continue;

      const blockHeightMm = (canvas.height / canvas.width) * contentWidthMm;

      if (blockHeightMm <= usableHeightMm) {
        if (cursorY > marginTopMm && cursorY + blockHeightMm > pageHeightMm - marginBottomMm) {
          doc.addPage();
          cursorY = marginTopMm;
        }
        doc.addImage(
          canvas.toDataURL('image/png'),
          'PNG',
          marginXMm,
          cursorY,
          contentWidthMm,
          blockHeightMm,
          undefined,
          'FAST',
        );
        cursorY += blockHeightMm + blockGapMm;
      } else {
        // 超长单题（如含大段解析）按页高自然切片，避免内容被裁剪
        if (cursorY > marginTopMm) {
          doc.addPage();
          cursorY = marginTopMm;
        }
        const pxPerMm = canvas.width / contentWidthMm;
        const sliceHeightPx = Math.floor(usableHeightMm * pxPerMm);
        let offsetY = 0;

        while (offsetY < canvas.height) {
          const currentSlicePx = Math.min(sliceHeightPx, canvas.height - offsetY);
          const sliceCanvas = document.createElement('canvas');
          sliceCanvas.width = canvas.width;
          sliceCanvas.height = currentSlicePx;
          const ctx = sliceCanvas.getContext('2d');
          if (ctx) {
            ctx.fillStyle = '#ffffff';
            ctx.fillRect(0, 0, sliceCanvas.width, sliceCanvas.height);
            ctx.drawImage(
              canvas,
              0,
              offsetY,
              canvas.width,
              currentSlicePx,
              0,
              0,
              canvas.width,
              currentSlicePx,
            );
          }
          const sliceHeightMm = currentSlicePx / pxPerMm;
          doc.addImage(
            sliceCanvas.toDataURL('image/png'),
            'PNG',
            marginXMm,
            cursorY,
            contentWidthMm,
            sliceHeightMm,
            undefined,
            'FAST',
          );
          offsetY += currentSlicePx;
          if (offsetY < canvas.height) {
            doc.addPage();
            cursorY = marginTopMm;
          } else {
            cursorY += sliceHeightMm + blockGapMm;
          }
        }
      }
    }

    doc.save(filename);
  } finally {
    host.remove();
  }
}
